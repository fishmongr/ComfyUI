import fs from 'node:fs/promises';
import path from 'node:path';
import { WorkflowId } from '../types.js';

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
  variant?: string;
  path: string;
  version: string;
  parameters?: Record<string, NodeFieldRef | NodeFieldRef[]>;
  assets?: Record<string, NodeFieldRef>;
  validation?: AssetValidation;
  metadata?: Record<string, unknown>;
  limits?: Record<string, { min?: number; max?: number; step?: number }>;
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

function cloneDeep<T>(value: T): T {
  if (typeof structuredClone === 'function') {
    return structuredClone(value);
  }
  return JSON.parse(JSON.stringify(value));
}

export class WorkflowTemplateManager {
  private constructor(
    private readonly manifest: WorkflowManifest,
    private readonly baseDir: string,
    private readonly cache: Map<string, Record<string, unknown>>,
  ) {}

  static async create(manifestPath: string): Promise<WorkflowTemplateManager> {
    const absolutePath = path.resolve(manifestPath);
    const manifestBuffer = await fs.readFile(absolutePath, 'utf-8');
    const manifest = JSON.parse(manifestBuffer) as WorkflowManifest;
    return new WorkflowTemplateManager(manifest, path.dirname(absolutePath), new Map());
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
    const templatePath = path.isAbsolute(descriptor.path)
      ? descriptor.path
      : path.join(this.baseDir, descriptor.path);
    const graph = await this.loadGraph(templatePath);
    return {
      descriptor,
      path: templatePath,
      graph,
      defaultAssets: this.manifest.defaultAssets,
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
    // Prefer templates marked as default variant
    const defaultVariant = candidates.find((tpl) => !tpl.variant || tpl.variant === 'default');
    return defaultVariant || candidates[0];
  }

  private async loadGraph(templatePath: string): Promise<Record<string, unknown>> {
    if (!this.cache.has(templatePath)) {
      const buffer = await fs.readFile(templatePath, 'utf-8');
      const parsed = JSON.parse(buffer);
      if (typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`Workflow template ${templatePath} must be a JSON object of nodes`);
      }
      this.cache.set(templatePath, parsed);
    }
    return cloneDeep(this.cache.get(templatePath)!);
  }
}
