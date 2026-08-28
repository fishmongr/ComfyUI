import fs from 'node:fs/promises';
import path from 'node:path';
import { WorkflowId } from '../types.js';
import { logger } from '../logger.js';
import { applyPlatformLoaderOverrides, type ComfyPlatform } from './platformOverrides.js';

export interface NodeFieldRef {
  node: string;
  path: string;
  optional?: boolean;
  description?: string;
  jobKey?: string | string[];
  /** Reference to a key in the manifest's defaultAssets for fallback */
  defaultAsset?: string;
}

export interface AssetValidation {
  /**
   * At least one of these asset keys must be provided.
   * Keys are the jobKey values from assets (e.g., 'referenceImage', 'referenceImageEnd').
   */
  requireAtLeastOneOf?: string[];
}

export interface WorkflowTemplateDescriptor {
  id: string;
  workflowId: WorkflowId;
  /** Template variant (e.g., 't2i', 'i2i') - templates with same workflowId share model files */
  variant?: string;
  /** If true, this is the default template for the workflowId when no variant is specified */
  isDefault?: boolean;
  path: string;
  version: string;
  parameters?: Record<string, NodeFieldRef | NodeFieldRef[]>;
  assets?: Record<string, NodeFieldRef>;
  validation?: AssetValidation;
  metadata?: Record<string, unknown>;
  limits?: Record<string, { min?: number; max?: number; step?: number; default?: unknown }>;
  allowedValues?: Record<string, unknown[]>;
}

export interface WorkflowManifest {
  version: string;
  /** Default asset paths by type (e.g., { image: "test-assets/placeholder.jpg" }) */
  defaultAssets?: Record<string, string>;
  templates: WorkflowTemplateDescriptor[];
}

export interface WorkflowTemplateInstance {
  descriptor: WorkflowTemplateDescriptor;
  graph: Record<string, unknown>;
  path: string;
  /** Default asset paths from the manifest */
  defaultAssets?: Record<string, string>;
}

export interface StaticLoraReference {
  workflowId: WorkflowId;
  templateId: string;
  nodeId: string;
  filename: string;
}

function cloneDeep<T>(value: T): T {
  if (typeof structuredClone === 'function') {
    return structuredClone(value);
  }
  return JSON.parse(JSON.stringify(value));
}

export class WorkflowTemplateManager {
  /** Tracks base directories for each manifest (needed for resolving relative paths) */
  private readonly manifestBaseDirs: Map<string, string> = new Map();
  /** Tracks default assets per manifest source */
  private readonly manifestDefaultAssets: Map<string, Record<string, string>> = new Map();

  private constructor(
    private readonly manifest: WorkflowManifest,
    private readonly baseDir: string,
    private readonly cache: Map<string, Record<string, unknown>>,
    /**
     * Compute backend the graphs will run on. Platform loader overrides (fp8
     * -> GGUF/bf16 on mps) are applied once, when a template is first parsed,
     * so every consumer of getTemplate() sees the same rewritten graph.
     */
    private readonly platform: ComfyPlatform,
  ) {
    // Track the primary manifest
    this.manifestBaseDirs.set('primary', baseDir);
    if (manifest.defaultAssets) {
      this.manifestDefaultAssets.set('primary', manifest.defaultAssets);
    }
  }

  static async create(
    manifestPath: string,
    options: { platform?: ComfyPlatform } = {},
  ): Promise<WorkflowTemplateManager> {
    const absolutePath = path.resolve(manifestPath);
    const manifestBuffer = await fs.readFile(absolutePath, 'utf-8');
    const manifest = JSON.parse(manifestBuffer) as WorkflowManifest;
    return new WorkflowTemplateManager(
      manifest,
      path.dirname(absolutePath),
      new Map(),
      options.platform ?? 'cuda',
    );
  }

  /** Compute backend whose loader overrides are applied to every template. */
  get comfyPlatform(): ComfyPlatform {
    return this.platform;
  }

  /**
   * Load an additional manifest and merge its templates.
   * Templates from additional manifests are added to the existing set.
   * If a manifest file doesn't exist, it's silently skipped.
   *
   * @param manifestPath - Path to the additional manifest file
   * @returns true if loaded successfully, false if file doesn't exist
   */
  async loadAdditionalManifest(manifestPath: string): Promise<boolean> {
    try {
      const absolutePath = path.resolve(manifestPath);
      const manifestBuffer = await fs.readFile(absolutePath, 'utf-8');
      const additionalManifest = JSON.parse(manifestBuffer) as WorkflowManifest;

      const manifestDir = path.dirname(absolutePath);
      const manifestKey = absolutePath;

      // Track the base directory for this manifest
      this.manifestBaseDirs.set(manifestKey, manifestDir);
      if (additionalManifest.defaultAssets) {
        this.manifestDefaultAssets.set(manifestKey, additionalManifest.defaultAssets);
      }

      // Add templates with source tracking
      for (const template of additionalManifest.templates) {
        // Store source manifest info in metadata
        const enrichedTemplate: WorkflowTemplateDescriptor = {
          ...template,
          metadata: {
            ...template.metadata,
            _sourceManifest: manifestKey,
          },
        };
        this.manifest.templates.push(enrichedTemplate);
      }

      return true;
    } catch (error: unknown) {
      // Silently skip if file doesn't exist
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return false;
      }
      throw error;
    }
  }

  /**
   * Load multiple additional manifests.
   * @param manifestPaths - Array of paths to additional manifest files
   * @returns Number of manifests successfully loaded
   */
  async loadAdditionalManifests(manifestPaths: string[]): Promise<number> {
    let loaded = 0;
    for (const manifestPath of manifestPaths) {
      if (await this.loadAdditionalManifest(manifestPath)) {
        loaded++;
      }
    }
    return loaded;
  }

  /** Get all workflow IDs that have templates registered */
  listWorkflowIds(): WorkflowId[] {
    const ids = new Set<WorkflowId>();
    for (const tpl of this.manifest.templates) {
      ids.add(tpl.workflowId);
    }
    return Array.from(ids);
  }

  /** Get all template variants for a given workflow ID */
  listVariants(workflowId: WorkflowId): WorkflowTemplateDescriptor[] {
    return this.manifest.templates.filter((tpl) => tpl.workflowId === workflowId);
  }

  /**
   * Return literal LoRA filenames baked into the selected workflow templates.
   * These must be present in the API model catalog before the worker can
   * safely advertise the workflow; otherwise ComfyUI rejects the prompt before
   * execution with value_not_in_list.
   */
  async listStaticLoraReferences(workflowIds: WorkflowId[]): Promise<StaticLoraReference[]> {
    const selected = new Set(workflowIds);
    const references: StaticLoraReference[] = [];

    for (const descriptor of this.manifest.templates) {
      if (!selected.has(descriptor.workflowId)) continue;

      const sourceManifest = descriptor.metadata?._sourceManifest as string | undefined;
      const templateBaseDir = sourceManifest
        ? this.manifestBaseDirs.get(sourceManifest) || this.baseDir
        : this.baseDir;
      const templatePath = path.isAbsolute(descriptor.path)
        ? descriptor.path
        : path.join(templateBaseDir, descriptor.path);
      const graph = await this.loadGraph(templatePath);

      for (const [nodeId, rawNode] of Object.entries(graph)) {
        if (!rawNode || typeof rawNode !== 'object' || Array.isArray(rawNode)) continue;
        const inputs = (rawNode as { inputs?: unknown }).inputs;
        if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs)) continue;
        const filename = (inputs as Record<string, unknown>).lora_name;
        if (typeof filename !== 'string' || filename.length === 0) continue;
        references.push({
          workflowId: descriptor.workflowId,
          templateId: descriptor.id,
          nodeId,
          filename,
        });
      }
    }

    return references;
  }

  /** Check if a workflow ID has any registered templates */
  hasWorkflow(workflowId: WorkflowId): boolean {
    return this.manifest.templates.some((tpl) => tpl.workflowId === workflowId);
  }

  /** Get a template instance for a workflow ID, optionally specifying a variant */
  async getTemplate(
    workflowId: WorkflowId,
    variant?: string,
  ): Promise<WorkflowTemplateInstance> {
    const descriptor = this.pickDescriptor(workflowId, variant);
    if (!descriptor) {
      throw new Error(`No workflow template registered for ${workflowId}${variant ? ` (${variant})` : ''}`);
    }

    // Determine the base directory for this template
    const sourceManifest = descriptor.metadata?._sourceManifest as string | undefined;
    const templateBaseDir = sourceManifest
      ? this.manifestBaseDirs.get(sourceManifest) || this.baseDir
      : this.baseDir;

    const templatePath = path.isAbsolute(descriptor.path)
      ? descriptor.path
      : path.join(templateBaseDir, descriptor.path);
    const graph = await this.loadGraph(templatePath);

    // Get default assets from the appropriate manifest and resolve paths
    const rawDefaultAssets = sourceManifest
      ? this.manifestDefaultAssets.get(sourceManifest) || this.manifest.defaultAssets
      : this.manifest.defaultAssets;

    // Resolve default asset paths relative to the manifest base directory
    const defaultAssets: Record<string, string> | undefined = rawDefaultAssets
      ? Object.fromEntries(
          Object.entries(rawDefaultAssets).map(([key, assetPath]) => [
            key,
            path.isAbsolute(assetPath) ? assetPath : path.join(templateBaseDir, assetPath),
          ]),
        )
      : undefined;

    return {
      descriptor,
      path: templatePath,
      graph,
      defaultAssets,
    };
  }

  private pickDescriptor(workflowId: WorkflowId, variant?: string) {
    const candidates = this.manifest.templates.filter(
      (tpl) => tpl.workflowId === workflowId && (!variant || tpl.variant === variant),
    );
    if (candidates.length === 0) {
      return null;
    }
    if (variant) {
      return candidates[0];
    }
    // Prefer templates marked as default (isDefault: true or no variant specified)
    const defaultVariant = candidates.find(
      (tpl) => tpl.isDefault === true || !tpl.variant || tpl.variant === 'default'
    );
    return defaultVariant || candidates[0];
  }

  private async loadGraph(templatePath: string): Promise<Record<string, unknown>> {
    if (!this.cache.has(templatePath)) {
      const buffer = await fs.readFile(templatePath, 'utf-8');
      const parsed = JSON.parse(buffer);
      if (typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`Workflow template ${templatePath} must be a JSON object of nodes`);
      }
      // Node ids are preserved, so manifest parameter paths still resolve.
      // Logged once per template because the rewritten graph is what gets cached.
      const applied = applyPlatformLoaderOverrides(parsed as Record<string, unknown>, this.platform);
      for (const { nodeId, override } of applied) {
        logger.info(
          `Applied ${this.platform} loader override in ${path.basename(templatePath)}: ` +
          `node ${nodeId} ${override.from.classType}(${override.from.file}) -> ` +
          `${override.to.classType}(${override.to.file})`,
        );
      }
      this.cache.set(templatePath, parsed);
    }
    return cloneDeep(this.cache.get(templatePath)!);
  }
}
