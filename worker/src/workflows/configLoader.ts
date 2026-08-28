import fs from 'node:fs';
import path from 'node:path';
import { WorkflowId } from '../types.js';
import { logger } from '../logger.js';
import { WorkerConfig } from '../config.js';
import { ComfySession, RemoteModelInfo } from '../comfy/session.js';
import { httpClient } from '../utils/httpClient.js';
import {
  BYTES_PER_GIB,
  getVramDownloadFileLimitBytes,
  getVramDownloadFileLimitGB,
} from '../utils/vramDownloadLimit.js';
import { verifyFileIntegrityMarkerSync } from '../utils/fileIntegrity.js';
import { applyPlatformCatalogOverrides } from './platformOverrides.js';

export const NOSANA_MINIMAX_CONFIG_MIN_VRAM_GB = 31;

/**
 * High-VRAM Nosana nodes use the reduced MiniMax catalog instead of filling
 * ephemeral storage with every model in the general worker catalog.
 */
export function getWorkflowConfigurationUrl(
  apiBaseUrl: string,
  isNosanaWorker: boolean,
  vramGB: number | null,
): string {
  const baseUrl = `${apiBaseUrl}/v1/worker/config/comfy`;
  return isNosanaWorker &&
    vramGB !== null &&
    vramGB >= NOSANA_MINIMAX_CONFIG_MIN_VRAM_GB
    ? `${baseUrl}?filter=minimax`
    : baseUrl;
}

/**
 * Model file descriptor from the Sogni API config.
 */
export interface ModelFileDescriptor {
  tensorFile: string;
  destinationFolder: string;
  tensorDownload: string;
  bytes: number;
  /** Declared byte count is authoritative rather than capacity-only metadata. */
  bytesExact?: boolean;
  sha256?: string;
  description?: string;
}

/**
 * Download group from the Sogni API config.
 */
export interface DownloadGroup {
  description: string;
  files: ModelFileDescriptor[];
  /**
   * Minimum GPU VRAM (GB) required to host this whole dependency pack. Workers
   * below this skip every workflow that depends on the pack. Absent = no minimum.
   */
  minVramGB?: number;
  /**
   * When true, this pack belongs to a "spicy" (uncensored/mature) model. Hosts
   * that opt out via DISABLE_SPICY_MODELS=1 skip workflows depending on it.
   */
  spicy?: boolean;
}

/**
 * Workflow configuration from the Sogni API.
 */
export interface PromptSafetyConfig {
  lastUpdated?: string;
  nsfwTextTerms?: string[];
}

export interface WorkflowConfig {
  lastUpdated: string;
  downloads: Record<string, DownloadGroup>;
  workflowDependencies: Record<string, string[]>;
}

export interface LocalModelInventory {
  installedFiles: ModelFileDescriptor[];
  verifiedFiles: ModelFileDescriptor[];
  unverifiedFiles: ModelFileDescriptor[];
}

/**
 * VRAM requirements for specific workflow IDs (exact match).
 * Checked before pattern-based requirements.
 */
const WORKFLOW_VRAM_REQUIREMENTS: Record<string, { minVramGB: number; label: string }> = {
  // LightX2V T2V uses 4-step LoRA distillation - can run on 16GB GPUs
  // 'wan_v2.2-14b-fp8_t2v_lightx2v': { minVramGB: 16, label: '14B T2V LightX2V' },
  'ltx25-22b-int8_t2v_distilled': { minVramGB: 23, label: 'LTX-2.5 22B Distilled' },
  'ltx25-22b-int8_i2v_distilled': { minVramGB: 23, label: 'LTX-2.5 22B Distilled' },
  'ltx25-22b-int8_a2v_distilled': { minVramGB: 23, label: 'LTX-2.5 22B Distilled' },
  'ltx25-22b-int8_ia2v_distilled': { minVramGB: 23, label: 'LTX-2.5 22B Distilled' },
  'ltx25-22b-int8_t2v_dev': { minVramGB: 32, label: 'LTX-2.5 22B Dev' },
  'ltx25-22b-int8_i2v_dev': { minVramGB: 32, label: 'LTX-2.5 22B Dev' },
  'ltx25-22b-int8_a2v_dev': { minVramGB: 32, label: 'LTX-2.5 22B Dev' },
  'ltx25-22b-int8_ia2v_dev': { minVramGB: 32, label: 'LTX-2.5 22B Dev' },
  'ltx25-22b-int8_v2v_distilled': { minVramGB: 23, label: 'LTX-2.5 22B Distilled V2V' },
  'ltx25-22b-int8_v2v_dev': { minVramGB: 32, label: 'LTX-2.5 22B Dev V2V' },
};

/**
 * Workflows that should only be available in non-production environments.
 * These are experimental or beta features that need testing before production rollout.
 */
const NON_PRODUCTION_ONLY_WORKFLOWS: string[] = [
  // Initial LTX-2.5 production support is intentionally Turbo/Distilled only.
  // Keep the Dev graphs available for isolated diagnostics, but never let a
  // stale API catalog or PREFERRED_WORKFLOW_IDS opt a production worker into
  // the unpublished, unvalidated full-Dev path.
  'ltx25-22b-int8_t2v_dev',
  'ltx25-22b-int8_i2v_dev',
  'ltx25-22b-int8_a2v_dev',
  'ltx25-22b-int8_ia2v_dev',
  'ltx25-22b-int8_v2v_dev',
];

export function isProductionWorkflowAllowed(workflowId: WorkflowId): boolean {
  return !NON_PRODUCTION_ONLY_WORKFLOWS.includes(workflowId);
}

/**
 * Exact model paths retired from the persistent ComfyUI models volume.
 * Keep this list explicit; cleanup must never infer deletion targets from
 * catalog drift or broad filename patterns.
 */
const RETIRED_MODEL_FILES = [
  // LightX2V v0.1 remains in the API group temporarily so pre-1.0.167 workers
  // can still boot, but this release must neither retain nor download it.
  'models/loras/minimax_h3_fl2v_lightx2v_turbo_4step_v0.1_comfy.safetensors',
  // The 544p 8-step LoRA is superseded by the 768p 4-step LoRA. It stays in the
  // API group for pre-1.0.175 workers; this release must not download it.
  'models/loras/minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors',
  // The 768p 4-step v1.0 LoRA is superseded by v1.1 (same size/shifts). It
  // stays in the API group for pre-1.0.180 workers; this release must not
  // download it and prunes it from persistent volumes.
  'models/loras/minimax_h3_fl2v_turbo_4step_v1.0_768p_comfyui_bf16.safetensors',
  'models/loras/krea2_identity_edit_sogni_v0_1_alpha.safetensors',
  'models/loras/krea2_identity_edit_sogni_v0_2_alpha.safetensors',
  // Paid-license image models removed from the Supernet catalog.
  'models/diffusion_models/flux2_dev_fp8mixed.safetensors',
  'models/text_encoders/mistral_3_small_flux2_fp8.safetensors',
  'models/vae/flux2-vae.safetensors',
  'models/diffusion_models/flux1-krea-dev_fp8_scaled.safetensors',
  // Wan Animate 2 dependency packs withdrawn from the default model catalog.
  // These are the packs' only exclusive files; all pre-existing Wan 2.2 and
  // Wan Animate assets remain supported and must be preserved.
  'models/diffusion_models/wan_animate_2_int8_convrot.safetensors',
  'models/diffusion_models/wan_animate_2_distill_int8_convrot.safetensors',
  'models/vae/Wan2_1_VAE_bf16.safetensors',
] as const;

const RETIRED_MODEL_FILE_SET = new Set<string>(RETIRED_MODEL_FILES);

/**
 * Remove exact retired assets from an API response before any model inventory
 * or download planning. This permits a migration catalog to keep legacy files
 * available for old worker images without making this release re-download a
 * file it deletes from persistent storage.
 */
export function filterRetiredModelFiles(config: WorkflowConfig): number {
  let filtered = 0;
  for (const group of Object.values(config.downloads)) {
    group.files = group.files.filter((file) => {
      const destination = file.destinationFolder
        .replace(/^ComfyUI[\\/]/, '')
        .replaceAll('\\', '/')
        .replace(/\/$/, '');
      const relativePath = `${destination}/${file.tensorFile}`;
      if (!RETIRED_MODEL_FILE_SET.has(relativePath)) {
        return true;
      }
      filtered++;
      return false;
    });
  }
  return filtered;
}

/**
 * VRAM requirements for different model sizes (in GB).
 * Workflows with these patterns in their ID require the specified VRAM.
 */
const MODEL_VRAM_REQUIREMENTS: { pattern: RegExp; minVramGB: number; label: string }[] = [
  // Video models (Wan 2.2, LTX2)
  // 14B/19B FP8 models work on 24GB GPUs (RTX 4090, 3090, etc.)
  // Using 23GB threshold to accommodate GPUs that report slightly less than 24GB
  { pattern: /14b/i, minVramGB: 23, label: '14B' },
  { pattern: /19b/i, minVramGB: 23, label: '19B' },  // LTX2 models
  { pattern: /22b/i, minVramGB: 23, label: '22B' },  // LTX2.3/LTX2.5 models
  // LTX-2.3 10Eros v1.4 (~27GB fp8mixed full checkpoint must sit resident): 32GB-class GPUs only.
  // Threshold 30 (not 32) matches the socket router's LTX23_10EROS_MIN_VRAM_GB and tolerates
  // 32GB cards that report slightly under 32 (ECC/VM) after rounding; still excludes 24GB cards.
  { pattern: /10eros/i, minVramGB: 30, label: 'LTX-2.3 10Eros' },
  { pattern: /6b/i, minVramGB: 16, label: '6B' },
  // Image models (workflow IDs use underscore format from Sogni API)
  // Qwen Image Edit 2511 - 24GB VRAM
  { pattern: /^qwen_image_edit_2511_fp8/i, minVramGB: 24, label: 'Qwen Image Edit 2511 FP8' },
  { pattern: /^z_image_turbo_bf16$/i, minVramGB: 16, label: 'Z-Image Turbo BF16' },
  // Krea 2 Turbo FP8 (distilled): fits 16GB; requires ComfyUI core Krea 2 support (krea2 CLIP type)
  { pattern: /^krea2_turbo_fp8_scaled$/i, minVramGB: 16, label: 'Krea 2 Turbo FP8' },
  { pattern: /^krea2_identity_edit_v1_2$/i, minVramGB: 16, label: 'Krea 2 Identity Edit v1.2' },
  { pattern: /^krea2_identity_edit_sogni_v0_3_alpha$/i, minVramGB: 16, label: 'Sogni Krea 2 Identity Edit v0.3 Alpha' },
  { pattern: /^dark_beast_krea2_identity_edit_v1_2$/i, minVramGB: 16, label: 'Dark Beast KREA 2 Identity Edit v1.2' },
  { pattern: /^dark_beast_z_image_turbo_v9_bf16$/i, minVramGB: 16, label: 'Dark Beast Z-Image Turbo v9 BF16' },
  { pattern: /^dark_beast_krea2_fp8$/i, minVramGB: 16, label: 'Dark Beast KREA 2 黑兽 FP8' },
  { pattern: /^one_obsession_v22_fp16$/i, minVramGB: 16, label: 'One Obsession v22 FP16' },
  { pattern: /^ace_step_1\.5_xl_/i, minVramGB: 20, label: 'ACE-Step 1.5 XL' },
  { pattern: /^minimax_music3$/i, minVramGB: 24, label: 'MiniMax Music 3' },
];

/**
 * Default minimum VRAM for workflows without a specific size pattern.
 */
const DEFAULT_MIN_VRAM_GB = 16;

/**
 * Result of validating and updating the default workflow ID.
 */
export interface DefaultWorkflowValidationResult {
  /** Whether validation succeeded (workflow is valid or was updated) */
  success: boolean;
  /** The validated/updated workflow ID (null if no valid workflows available) */
  workflowId: WorkflowId | null;
  /** The original workflow ID before any changes */
  originalWorkflowId: string | null;
  /** Whether the workflow ID was changed during validation */
  wasUpdated: boolean;
  /** Reason for the update (if any) */
  reason?: string;
}

/**
 * Tracks which workflows are available based on downloaded models.
 */
export class WorkflowConfigLoader {
  private config: WorkflowConfig | null = null;
  private availableWorkflows: Set<WorkflowId> = new Set();
  private preferredWorkflows: WorkflowId[] | null = null;
  private vramGB: number | null = null;
  private vramFilteredWorkflows: WorkflowId[] = [];
  private hasLoggedVramFiltering = false;
  /** The validated default workflow ID for hot-loading at boot */
  private defaultWorkflowId: WorkflowId | null = null;
  /** Most recent local integrity failure, keyed by the resolved model path. */
  private localIntegrityFailures = new Map<string, string>();

  constructor(
    private readonly workerConfig: WorkerConfig,
  ) {
    // Parse PREFERRED_WORKFLOW_IDS from environment
    // If not set, all available workflows will be supported
    const preferred = process.env.PREFERRED_WORKFLOW_IDS;
    if (preferred) {
      this.preferredWorkflows = preferred.split(',').map(id => id.trim()) as WorkflowId[];
      logger.info(`PREFERRED_WORKFLOW_IDS: ${this.preferredWorkflows.join(', ')}`);
    } else {
      logger.info('PREFERRED_WORKFLOW_IDS not set - will support all available workflows');
    }

    // Log DEFAULT_WORKFLOW_ID configuration (similar to automatic-query)
    if (workerConfig.defaultWorkflowId) {
      logger.info(`DEFAULT_WORKFLOW_ID loaded from environment: ${workerConfig.defaultWorkflowId}`);
    } else {
      logger.info('DEFAULT_WORKFLOW_ID not set - will use automatic selection');
    }
  }

  /**
   * Set the available VRAM for filtering workflows.
   * Must be called before getTargetWorkflows() for VRAM filtering to take effect.
   */
  setVRAM(vramGB: number | null): void {
    this.vramGB = vramGB;
    if (vramGB !== null) {
      logger.info(`VRAM constraint set: ${vramGB}GB`);
    }
  }

  /**
   * Return a human-readable reason when a workflow should be excluded for VRAM.
   */
  private getWorkflowVramExclusionReason(workflowId: WorkflowId): string | null {
    // Host-level "spicy" opt-out (independent of VRAM): a host with
    // DISABLE_SPICY_MODELS=1 skips any workflow whose dependency packs are
    // flagged spicy (10Eros, dark_beast, etc.).
    if (this.workerConfig.hostSpicyModels === false) {
      const spicy = this.getRequiredGroupsForWorkflow(workflowId).find(([, g]) => g.spicy);
      if (spicy) {
        return `spicy pack '${spicy[0]}' skipped (DISABLE_SPICY_MODELS=1)`;
      }
    }

    if (this.vramGB === null) {
      // No VRAM info available - allow all workflows
      return null;
    }

    // Data-driven per-pack VRAM gate: skip if any required dependency pack
    // declares a minVramGB above the detected VRAM.
    const underVram = this.getRequiredGroupsForWorkflow(workflowId).find(
      ([, g]) => typeof g.minVramGB === 'number' && this.vramGB! < g.minVramGB,
    );
    if (underVram) {
      return `dependency pack '${underVram[0]}' requires ${underVram[1].minVramGB}GB VRAM (have ${this.vramGB}GB)`;
    }

    const oversizedFile = this.getFirstRequiredFileLargerThanVram(workflowId);
    if (oversizedFile) {
      const limitGB = getVramDownloadFileLimitGB(this.vramGB);
      const limitDescription = limitGB === this.vramGB
        ? `detected VRAM (${this.vramGB}GB)`
        : `${limitGB}GB-class file limit for detected VRAM (${this.vramGB}GB)`;
      return `${oversizedFile.file.tensorFile} is ${oversizedFile.sizeGB.toFixed(2)}GB, ` +
        `larger than ${limitDescription}`;
    }

    // Check exact workflow ID match first
    const exactMatch = WORKFLOW_VRAM_REQUIREMENTS[workflowId];
    if (exactMatch && this.vramGB < exactMatch.minVramGB) {
      return `${exactMatch.label} requires ${exactMatch.minVramGB}GB VRAM (have ${this.vramGB}GB)`;
    }

    // Check each model size pattern
    for (const { pattern, minVramGB, label } of MODEL_VRAM_REQUIREMENTS) {
      if (pattern.test(workflowId) && this.vramGB < minVramGB) {
        return `${label} model requires ${minVramGB}GB VRAM (have ${this.vramGB}GB)`;
      }
    }

    // No specific pattern matched - use default minimum
    if (this.vramGB < DEFAULT_MIN_VRAM_GB) {
      return `Workflow requires ${DEFAULT_MIN_VRAM_GB}GB VRAM (have ${this.vramGB}GB)`;
    }

    return null;
  }

  /**
   * Find the first required model file that is larger than the detected GPU VRAM.
   */
  private getFirstRequiredFileLargerThanVram(
    workflowId: WorkflowId
  ): { file: ModelFileDescriptor; sizeGB: number } | null {
    if (!this.config || this.vramGB === null) {
      return null;
    }

    const maxBytes = getVramDownloadFileLimitBytes(this.vramGB);
    const files = this.getRequiredFilesForWorkflow(workflowId);
    return files
      .map(file => ({ file, sizeGB: file.bytes / BYTES_PER_GIB }))
      .find(({ file }) => file.bytes > maxBytes) || null;
  }

  /**
   * Filter workflows based on VRAM requirements.
   * Returns the filtered list and logs any excluded workflows (only on first call).
   */
  private filterWorkflowsByVram(workflows: WorkflowId[]): WorkflowId[] {
    // Nothing to exclude only when there is no VRAM constraint AND this host is
    // willing to serve spicy models. When VRAM is unknown but the host opted out
    // of spicy models, we must still run the loop so the spicy gate applies.
    if (this.vramGB === null && this.workerConfig.hostSpicyModels !== false) {
      return workflows;
    }

    const filtered: WorkflowId[] = [];
    const excluded: { workflowId: WorkflowId; reason: string }[] = [];

    for (const workflowId of workflows) {
      const exclusionReason = this.getWorkflowVramExclusionReason(workflowId);
      if (!exclusionReason) {
        filtered.push(workflowId);
      } else {
        excluded.push({
          workflowId,
          reason: exclusionReason,
        });
      }
    }

    // Log excluded workflows only once
    if (excluded.length > 0 && !this.hasLoggedVramFiltering) {
      this.hasLoggedVramFiltering = true;
      const vramLabel = this.vramGB === null ? 'unknown' : `${this.vramGB}GB`;
      logger.info(`Workflow filtering: excluded ${excluded.length} workflow(s) (VRAM ${vramLabel}, hostSpicyModels=${this.workerConfig.hostSpicyModels !== false}):`);
      for (const { workflowId, reason } of excluded) {
        logger.info(`  - ${workflowId}: ${reason}`);
      }
      this.vramFilteredWorkflows = excluded.map(e => e.workflowId);
    }

    return filtered;
  }

  /**
   * Get workflows that were excluded due to VRAM constraints.
   */
  getVramFilteredWorkflows(): WorkflowId[] {
    return this.vramFilteredWorkflows;
  }

  /**
   * Load workflow configuration from the Sogni API.
   */
  async loadConfiguration(retryCount = 0): Promise<WorkflowConfig> {
    const configUrl = getWorkflowConfigurationUrl(
      this.workerConfig.sogniHosts.api,
      this.workerConfig.isNosanaWorker,
      this.vramGB,
    );

    try {
      logger.info(`Loading workflow configuration from: ${configUrl}`);

      const response = await httpClient.get(configUrl);

      if (response.data.status !== 'success') {
        throw new Error(`API returned status: ${response.data.status}`);
      }

      this.config = response.data.data as WorkflowConfig;
      const retiredFileCount = filterRetiredModelFiles(this.config);
      if (retiredFileCount > 0) {
        logger.info(`Ignored ${retiredFileCount} retired model file(s) from the API configuration`);
      }
      // Swap catalog files the compute platform cannot load (fp8/nvfp4 on mps)
      // for the replacements the template loader overrides reference, so the
      // download plan, availability scans and integrity checks all agree with
      // the graphs that will actually be queued. No-op on cuda.
      const platformOverrides = applyPlatformCatalogOverrides(this.config, this.workerConfig.comfyPlatform);
      if (platformOverrides.length > 0) {
        logger.info(`Applied ${platformOverrides.length} ${this.workerConfig.comfyPlatform} model catalog override(s):`);
        for (const { groupKey, from, to } of platformOverrides) {
          logger.info(
            `  - ${groupKey}: ${from.tensorFile} -> ${to.tensorFile} ` +
            `(${(to.bytes / BYTES_PER_GIB).toFixed(2)}GB, ${to.destinationFolder})`,
          );
        }
      }
      logger.info(`Workflow configuration loaded (lastUpdated: ${this.config.lastUpdated})`);

      // Log all available workflows in config
      const allWorkflows = Object.keys(this.config.workflowDependencies);
      logger.info(`Supported workflows in config (${allWorkflows.length}):\n  - ${allWorkflows.join('\n  - ')}`);

      // Validate preferred workflows against available ones
      this.validatePreferredWorkflows();

      return this.config;
    } catch (error: any) {
      logger.error(`Failed to load workflow configuration (attempt ${retryCount + 1}): ${error?.message}`);

      if (retryCount < 2) {
        logger.info('Retrying configuration load in 10 seconds...');
        await new Promise(resolve => setTimeout(resolve, 10000));
        return this.loadConfiguration(retryCount + 1);
      }

      throw new Error('Failed to load workflow configuration after 3 attempts');
    }
  }

  /**
   * Load the prompt-safety vocabulary from its dedicated endpoint. Returns null
   * when the endpoint is unavailable; the caller then hard-fails rather than run
   * unfiltered (there is intentionally no embedded vocabulary in the worker image).
   */
  async loadPromptSafety(): Promise<PromptSafetyConfig | null> {
    const configUrl = `${this.workerConfig.sogniHosts.api}/v1/worker/config/prompt-safety`;

    try {
      const response = await httpClient.get(configUrl);
      if (response.data.status !== 'success' || !Array.isArray(response.data.data?.nsfwTextTerms)) {
        throw new Error(`API returned status: ${response.data.status}`);
      }
      const promptSafety = response.data.data as PromptSafetyConfig;
      logger.info(`Prompt-safety vocabulary loaded from dedicated endpoint (lastUpdated: ${promptSafety.lastUpdated})`);
      return promptSafety;
    } catch (error: any) {
      logger.warn(`Dedicated prompt-safety endpoint unavailable (${error?.message}); worker will fail closed`);
      return null;
    }
  }

  /**
   * Validate PREFERRED_WORKFLOW_IDS against available workflows in the config.
   */
  private validatePreferredWorkflows(): void {
    if (!this.config || !this.preferredWorkflows) return;

    const availableInConfig = Object.keys(this.config.workflowDependencies);
    const invalidWorkflows = this.preferredWorkflows.filter(
      id => !availableInConfig.includes(id)
    );
    const validWorkflows = this.preferredWorkflows.filter(
      id => availableInConfig.includes(id)
    );

    if (invalidWorkflows.length > 0) {
      logger.error(`Invalid PREFERRED_WORKFLOW_IDS found and will be skipped:\n  - ${invalidWorkflows.join('\n  - ')}`);
      logger.info(`Available workflows:\n  - ${availableInConfig.join('\n  - ')}`);
    }

    if (validWorkflows.length > 0) {
      this.preferredWorkflows = validWorkflows as WorkflowId[];
      logger.info(`Valid PREFERRED_WORKFLOW_IDS: ${validWorkflows.join(', ')}`);
    } else {
      this.preferredWorkflows = null;
      logger.warn('No valid PREFERRED_WORKFLOW_IDS found, will use all available workflows');
    }
  }

  /**
   * Get the list of workflows to support (preferred or all), filtered by VRAM requirements
   * and environment restrictions.
   */
  getTargetWorkflows(): WorkflowId[] {
    if (!this.config) {
      return [];
    }
    let baseWorkflows = this.preferredWorkflows || Object.keys(this.config.workflowDependencies) as WorkflowId[];

    // Filter out non-production workflows in production environment
    if (this.workerConfig.sogniEnv === 'production') {
      const filtered = baseWorkflows.filter(isProductionWorkflowAllowed);
      const excluded = baseWorkflows.filter(id => !isProductionWorkflowAllowed(id));
      if (excluded.length > 0) {
        logger.info(`Skipping non-production workflows in production: ${excluded.join(', ')}`);
      }
      baseWorkflows = filtered;
    }

    // Apply VRAM filtering
    return this.filterWorkflowsByVram(baseWorkflows);
  }

  /**
   * Get all model files required for a specific workflow.
   */
  getRequiredFilesForWorkflow(workflowId: WorkflowId): ModelFileDescriptor[] {
    if (!this.config) {
      throw new Error('Configuration not loaded');
    }

    const dependencies = this.config.workflowDependencies[workflowId];
    if (!dependencies) {
      return [];
    }

    const files: ModelFileDescriptor[] = [];
    for (const depKey of dependencies) {
      const group = this.config.downloads[depKey];
      if (group?.files) {
        files.push(...group.files);
      }
    }

    return files;
  }

  /**
   * Check the complete API model catalog for a filename. Startup template
   * compatibility uses the full catalog rather than a single workflow's
   * dependency packs because some legacy graphs intentionally reuse a model
   * acquired through another published workflow pack.
   */
  hasCatalogModelFile(filename: string, destinationFolder?: string): boolean {
    if (!this.config) {
      return false;
    }
    const normalizedDestination = destinationFolder
      ? this.normalizeDestinationFolder(destinationFolder).replaceAll('\\', '/').replace(/\/$/, '')
      : undefined;
    return Object.values(this.config.downloads).some((group) =>
      group.files.some((file) =>
        file.tensorFile === filename &&
        (!normalizedDestination ||
          this.normalizeDestinationFolder(file.destinationFolder)
            .replaceAll('\\', '/')
            .replace(/\/$/, '') === normalizedDestination)
      )
    );
  }

  /**
   * Return the [key, group] pairs of the download packs a workflow depends on.
   * Used for pack-level gating (minVramGB, spicy).
   */
  private getRequiredGroupsForWorkflow(workflowId: WorkflowId): [string, DownloadGroup][] {
    if (!this.config) {
      return [];
    }
    const dependencies = this.config.workflowDependencies[workflowId] ?? [];
    const groups: [string, DownloadGroup][] = [];
    for (const depKey of dependencies) {
      const group = this.config.downloads[depKey];
      if (group) {
        groups.push([depKey, group]);
      }
    }
    return groups;
  }

  /**
   * Normalize destination folder by stripping ComfyUI/ prefix if present.
   * The API returns paths like "ComfyUI/models/vae" but comfyRoot is already the ComfyUI directory.
   */
  private normalizeDestinationFolder(destinationFolder: string): string {
    return destinationFolder.replace(/^ComfyUI[\\/]/, '');
  }

  /**
   * Get the local path for a model file.
   */
  getLocalPath(comfyRoot: string, file: ModelFileDescriptor): string {
    const folder = this.normalizeDestinationFolder(file.destinationFolder);
    return path.join(comfyRoot, folder, file.tensorFile);
  }

  /**
   * Check which models are already downloaded locally.
   * Does not log warnings - use updateAvailableWorkflows for that.
   */
  checkDownloadedModels(comfyRoot: string): Map<string, boolean> {
    if (!this.config) {
      throw new Error('Configuration not loaded');
    }

    const status = new Map<string, boolean>();
    this.localIntegrityFailures.clear();

    for (const [, group] of Object.entries(this.config.downloads)) {
      for (const file of group.files) {
        const localPath = this.getLocalPath(comfyRoot, file);
        const integrity = verifyFileIntegrityMarkerSync(localPath, {
          expectedSize: file.bytes,
          expectedSizeExact: file.bytesExact,
          expectedSha256: file.sha256,
        });
        status.set(
          file.tensorFile,
          (status.get(file.tensorFile) ?? true) && integrity.valid,
        );
        if (!integrity.valid && integrity.reason && fs.existsSync(localPath)) {
          this.localIntegrityFailures.set(localPath, integrity.reason);
        }
      }
    }

    return status;
  }

  /**
   * Inventory unique catalog files on the local worker. A file is verified only
   * when its integrity marker still identifies the exact expected bytes. Call
   * this after full verification when deciding whether an unmarked file is
   * actually corrupt rather than merely inherited from an older worker image.
   */
  getLocalModelInventory(comfyRoot: string): LocalModelInventory {
    if (!this.config) {
      throw new Error('Configuration not loaded');
    }

    const installedFiles: ModelFileDescriptor[] = [];
    const verifiedFiles: ModelFileDescriptor[] = [];
    const unverifiedFiles: ModelFileDescriptor[] = [];
    const seenPaths = new Set<string>();

    for (const workflowId of this.getTargetWorkflows()) {
      for (const file of this.getRequiredFilesForWorkflow(workflowId)) {
        const localPath = this.getLocalPath(comfyRoot, file);
        if (seenPaths.has(localPath) || !fs.existsSync(localPath)) {
          continue;
        }
        seenPaths.add(localPath);
        installedFiles.push(file);

        const integrity = verifyFileIntegrityMarkerSync(localPath, {
          expectedSize: file.bytes,
          expectedSizeExact: file.bytesExact,
          expectedSha256: file.sha256,
        });
        (integrity.valid ? verifiedFiles : unverifiedFiles).push(file);
      }
    }

    return { installedFiles, verifiedFiles, unverifiedFiles };
  }

  /**
   * Compute the model files that belong EXCLUSIVELY to spicy (uncensored/mature)
   * models and are therefore safe to delete when this host has opted out of spicy
   * models (DISABLE_SPICY_MODELS=1).
   *
   * A file is spicy-exclusive iff it is required by at least one spicy-gated
   * workflow AND is NOT required by any non-spicy (SFW) workflow. Files are keyed
   * by their normalized full path (destinationFolder + tensorFile), so a shared
   * dependency referenced from multiple packs is deduped and — if any SFW workflow
   * uses it — always preserved. Purely config-derived; touches no disk.
   */
  getSpicyExclusiveFiles(): ModelFileDescriptor[] {
    if (!this.config) {
      return [];
    }
    const downloads = this.config.downloads;
    const wfdeps = this.config.workflowDependencies;

    const spicyGroups = new Set(
      Object.entries(downloads).filter(([, g]) => g.spicy).map(([key]) => key),
    );
    if (spicyGroups.size === 0) {
      return [];
    }

    const fileKey = (f: ModelFileDescriptor): string =>
      `${this.normalizeDestinationFolder(f.destinationFolder)}/${f.tensorFile}`;
    const filesForWorkflow = (wf: WorkflowId): ModelFileDescriptor[] => {
      const out: ModelFileDescriptor[] = [];
      for (const depKey of wfdeps[wf] ?? []) {
        const group = downloads[depKey];
        if (group?.files) {
          out.push(...group.files);
        }
      }
      return out;
    };

    // keep = every file any SFW workflow needs (protected, never deleted).
    // nsfw = every file some spicy workflow needs (deletion candidates).
    const keep = new Set<string>();
    const nsfw = new Map<string, ModelFileDescriptor>();
    for (const wf of Object.keys(wfdeps) as WorkflowId[]) {
      const isSpicy = (wfdeps[wf] ?? []).some(g => spicyGroups.has(g));
      if (isSpicy) {
        for (const f of filesForWorkflow(wf)) {
          nsfw.set(fileKey(f), f);
        }
      } else {
        for (const f of filesForWorkflow(wf)) {
          keep.add(fileKey(f));
        }
      }
    }

    const result: ModelFileDescriptor[] = [];
    for (const [key, f] of nsfw) {
      if (!keep.has(key)) {
        result.push(f);
      }
    }
    return result;
  }

  /**
   * Delete previously-downloaded spicy-exclusive model files from the local models
   * volume to reclaim disk when this host has opted out of spicy models. Never
   * deletes files shared with SFW models (see getSpicyExclusiveFiles). Best-effort:
   * per-file failures (missing, in use, permissions) are logged and swallowed, and
   * symlinks/directories are skipped, so worker startup is never blocked.
   *
   * Intended to run only on a local primary worker (which owns the models volume);
   * callers must not invoke it in remote-ComfyUI mode.
   */
  pruneSpicyModelFiles(comfyRoot: string): { deleted: number; freedBytes: number } {
    let deleted = 0;
    let freedBytes = 0;
    const candidates = this.getSpicyExclusiveFiles();
    if (candidates.length === 0) {
      return { deleted, freedBytes };
    }

    logger.info(
      `DISABLE_SPICY_MODELS=purge: scanning ${candidates.length} spicy-exclusive model file(s) for cleanup...`,
    );
    for (const file of candidates) {
      const localPath = this.getLocalPath(comfyRoot, file);
      try {
        const stat = fs.lstatSync(localPath); // lstat: never follow/delete through symlinks
        if (!stat.isFile()) {
          logger.warn(`  skipping non-regular-file entry: ${localPath}`);
          continue;
        }
        const size = stat.size;
        fs.unlinkSync(localPath);
        deleted++;
        freedBytes += size;
        logger.info(`  removed spicy model file (${(size / 1e9).toFixed(2)} GB): ${localPath}`);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'ENOENT') {
          continue; // not on disk -> nothing to reclaim
        }
        logger.warn(`  could not remove ${localPath}: ${(err as Error)?.message ?? err}`);
      }
    }
    if (deleted > 0) {
      logger.info(
        `Spicy model cleanup complete: removed ${deleted} file(s), freed ${(freedBytes / 1e9).toFixed(2)} GB.`,
      );
    } else {
      logger.info('Spicy model cleanup: no spicy-exclusive files present on disk.');
    }
    return { deleted, freedBytes };
  }

  /**
   * Check which models are available on a remote ComfyUI server.
   * Maps model files from config to their availability on the remote server.
   *
   * Supports both standard models/ paths and custom_nodes/ paths.
   * The ComfyUI /models API exposes custom_nodes as a folder with full relative paths.
   */
  checkRemoteModels(remoteModels: RemoteModelInfo): Map<string, boolean> {
    if (!this.config) {
      throw new Error('Configuration not loaded');
    }

    const status = new Map<string, boolean>();

    for (const [, group] of Object.entries(this.config.downloads)) {
      for (const file of group.files) {
        const exists = this.checkRemoteModelExists(file, remoteModels);
        status.set(file.tensorFile, exists);
      }
    }

    return status;
  }

  /**
   * Check if a specific model file exists on the remote server.
   */
  private checkRemoteModelExists(file: ModelFileDescriptor, remoteModels: RemoteModelInfo): boolean {
    const normalized = file.destinationFolder.replace(/^ComfyUI[\\/]/, '');

    // Check if this is a custom_nodes path
    if (normalized.startsWith('custom_nodes/') || normalized.startsWith('custom_nodes\\')) {
      // For custom_nodes, the API returns full relative paths like:
      // "comfyui_controlnet_aux\ckpts\yzd-v\DWPose\yolox_l.onnx"
      const customNodesModels = remoteModels.folders.get('custom_nodes') || [];

      // Build the expected relative path (without the custom_nodes/ prefix)
      // E.g., "custom_nodes/comfyui_controlnet_aux/ckpts/..." -> "comfyui_controlnet_aux/ckpts/.../filename"
      const relativePath = normalized
        .replace(/^custom_nodes[\\/]/, '')
        .replace(/\\/g, '/');
      const expectedPath = `${relativePath}/${file.tensorFile}`;

      // Check if any model in custom_nodes matches (normalize slashes for comparison)
      const exists = customNodesModels.some(m => {
        const normalizedModel = m.replace(/\\/g, '/');
        return normalizedModel === expectedPath ||
               normalizedModel.endsWith(`/${file.tensorFile}`);
      });

      return exists;
    }

    // Standard models/ path
    if (normalized.startsWith('models/') || normalized.startsWith('models\\')) {
      const folder = this.extractFolderName(file.destinationFolder);
      const modelsInFolder = remoteModels.folders.get(folder) || [];

      // Check if the model file exists in the folder
      return modelsInFolder.some(
        m => m === file.tensorFile || m.endsWith(`/${file.tensorFile}`) || m.endsWith(`\\${file.tensorFile}`)
      );
    }

    // Unknown path structure - log warning and assume it exists
    logger.warn(`Unknown model path structure for ${file.tensorFile}: ${file.destinationFolder}`);
    return true;
  }

  /**
   * Extract the model folder name from a destination folder path.
   * E.g., "ComfyUI/models/vae" -> "vae"
   */
  private extractFolderName(destinationFolder: string): string {
    // Remove ComfyUI/ prefix and models/ prefix
    const normalized = destinationFolder
      .replace(/^ComfyUI[\\/]/, '')
      .replace(/^models[\\/]/, '');
    // Get the first path segment
    const parts = normalized.split(/[\\/]/);
    return parts[0] || normalized;
  }

  /**
   * Scan available workflows using remote ComfyUI API.
   * Use this instead of scanAvailableWorkflows when connecting to a remote server.
   */
  async scanAvailableWorkflowsRemote(session: ComfySession): Promise<WorkflowId[]> {
    if (!this.config) {
      return [];
    }

    logger.info('Checking model availability on remote ComfyUI server...');
    const remoteModels = await session.fetchAllRemoteModels();

    const downloadedModels = this.checkRemoteModels(remoteModels);
    const available: WorkflowId[] = [];
    const workflowsToCheck = this.getTargetWorkflows();

    for (const workflowId of workflowsToCheck) {
      const requiredFiles = this.getRequiredFilesForWorkflow(workflowId);
      const allRequiredPresent = requiredFiles
        .every(f => downloadedModels.get(f.tensorFile));

      if (allRequiredPresent) {
        available.push(workflowId);
      }
    }

    return available;
  }

  /**
   * Update available workflows using remote ComfyUI API.
   * Use this instead of updateAvailableWorkflows when connecting to a remote server.
   */
  async updateAvailableWorkflowsRemote(session: ComfySession, logMissing = true): Promise<WorkflowId[]> {
    if (!this.config) {
      throw new Error('Configuration not loaded');
    }

    logger.info('Updating workflow availability from remote ComfyUI server...');
    const remoteModels = await session.fetchAllRemoteModels();

    const downloadedModels = this.checkRemoteModels(remoteModels);
    this.availableWorkflows.clear();

    const workflowsToCheck = this.getTargetWorkflows();

    for (const workflowId of workflowsToCheck) {
      const requiredFiles = this.getRequiredFilesForWorkflow(workflowId);
      const missingFiles = requiredFiles.filter(
        f => !downloadedModels.get(f.tensorFile)
      );

      if (missingFiles.length === 0) {
        this.availableWorkflows.add(workflowId);
      } else if (logMissing) {
        for (const file of missingFiles) {
          logger.warn(`Missing required model on remote server for ${workflowId}: ${file.tensorFile}`);
        }
      }
    }

    return Array.from(this.availableWorkflows);
  }

  /**
   * Silently scan for available workflows without logging warnings.
   * Useful for secondary workers polling for model availability.
   */
  scanAvailableWorkflows(comfyRoot: string): WorkflowId[] {
    if (!this.config) {
      return [];
    }

    const downloadedModels = this.checkDownloadedModels(comfyRoot);
    const available: WorkflowId[] = [];
    const workflowsToCheck = this.getTargetWorkflows();

    for (const workflowId of workflowsToCheck) {
      const requiredFiles = this.getRequiredFilesForWorkflow(workflowId);
      const allRequiredPresent = requiredFiles
        .every(f => downloadedModels.get(f.tensorFile));

      if (allRequiredPresent) {
        available.push(workflowId);
      }
    }

    return available;
  }

  /**
   * Check if at least one workflow is available.
   */
  hasAnyAvailableWorkflow(comfyRoot: string): boolean {
    return this.scanAvailableWorkflows(comfyRoot).length > 0;
  }

  /**
   * Determine which workflows are available based on downloaded models.
   * Logs warnings about missing models for target workflows.
   */
  updateAvailableWorkflows(comfyRoot: string, logMissing = true): WorkflowId[] {
    if (!this.config) {
      throw new Error('Configuration not loaded');
    }

    const downloadedModels = this.checkDownloadedModels(comfyRoot);
    this.availableWorkflows.clear();

    const workflowsToCheck = this.getTargetWorkflows();

    for (const workflowId of workflowsToCheck) {
      const requiredFiles = this.getRequiredFilesForWorkflow(workflowId);
      const missingFiles = requiredFiles.filter(
        f => !downloadedModels.get(f.tensorFile)
      );

      if (missingFiles.length === 0) {
        this.availableWorkflows.add(workflowId);
      } else if (logMissing) {
        // Only warn about missing models for workflows we care about
        for (const file of missingFiles) {
          const localPath = this.getLocalPath(comfyRoot, file);
          const integrityFailure = this.localIntegrityFailures.get(localPath);
          logger.warn(
            integrityFailure
              ? `Required model is not verified for ${workflowId}: ${file.tensorFile} (${integrityFailure})`
              : `Missing required model for ${workflowId}: ${file.tensorFile}`
          );
        }
      }
    }

    return Array.from(this.availableWorkflows);
  }

  /**
   * Check if a specific workflow is available.
   */
  isWorkflowAvailable(workflowId: WorkflowId): boolean {
    return this.availableWorkflows.has(workflowId);
  }

  /**
   * Mark a workflow as available (used in trust mode).
   */
  markWorkflowAvailable(workflowId: WorkflowId): void {
    this.availableWorkflows.add(workflowId);
  }

  /**
   * Get the list of available workflow IDs.
   */
  getAvailableWorkflows(): WorkflowId[] {
    return Array.from(this.availableWorkflows);
  }

  /**
   * Get all workflow IDs from the config (regardless of availability).
   */
  getAllWorkflowIds(): WorkflowId[] {
    if (!this.config) {
      return [];
    }
    return Object.keys(this.config.workflowDependencies) as WorkflowId[];
  }

  /**
   * Get files that need to be downloaded for target workflows.
   */
  getMissingFiles(comfyRoot: string, workflowIds?: WorkflowId[]): ModelFileDescriptor[] {
    if (!this.config) {
      throw new Error('Configuration not loaded');
    }

    const targetWorkflows = workflowIds || this.getTargetWorkflows();
    const downloadedModels = this.checkDownloadedModels(comfyRoot);
    const missingFiles: ModelFileDescriptor[] = [];
    const seen = new Set<string>();

    for (const workflowId of targetWorkflows) {
      const files = this.getRequiredFilesForWorkflow(workflowId);
      for (const file of files) {
        if (!seen.has(file.tensorFile) && !downloadedModels.get(file.tensorFile)) {
          seen.add(file.tensorFile);
          missingFiles.push(file);
        }
      }
    }

    return missingFiles;
  }

  /**
   * Existing files that need their first checksum verification (or whose old
   * marker no longer matches). This migration is intentionally separate from
   * missing-file downloads so cached-only primaries can validate shared model
   * bytes without gaining permission to fetch anything. Secondary workers do
   * not write markers; they observe the primary's completed markers while
   * polling the shared volume.
   */
  getUnverifiedExistingFiles(comfyRoot: string): ModelFileDescriptor[] {
    if (!this.config) {
      throw new Error('Configuration not loaded');
    }

    const files: ModelFileDescriptor[] = [];
    const seenPaths = new Set<string>();
    for (const workflowId of this.getTargetWorkflows()) {
      for (const file of this.getRequiredFilesForWorkflow(workflowId)) {
        const localPath = this.getLocalPath(comfyRoot, file);
        if (seenPaths.has(localPath) || !fs.existsSync(localPath)) {
          continue;
        }
        seenPaths.add(localPath);
        if (!verifyFileIntegrityMarkerSync(localPath, {
          expectedSize: file.bytes,
          expectedSizeExact: file.bytesExact,
          expectedSha256: file.sha256,
        }).valid) {
          files.push(file);
        }
      }
    }
    return files;
  }

  /**
   * Get all files that would be needed for all target workflows.
   */
  getAllRequiredFiles(): ModelFileDescriptor[] {
    if (!this.config) {
      return [];
    }

    const allFiles: ModelFileDescriptor[] = [];
    const seen = new Set<string>();

    for (const workflowId of this.getTargetWorkflows()) {
      const files = this.getRequiredFilesForWorkflow(workflowId);
      for (const file of files) {
        if (!seen.has(file.tensorFile)) {
          seen.add(file.tensorFile);
          allFiles.push(file);
        }
      }
    }

    return allFiles;
  }

  /**
   * Get the validated default workflow ID.
   * Must call validateAndUpdateDefaultWorkflow first.
   */
  getDefaultWorkflowId(): WorkflowId | null {
    return this.defaultWorkflowId;
  }

  /**
   * Validate and update the DEFAULT_WORKFLOW_ID based on available workflows.
   * Similar to automatic-query's validateAndUpdateDefaultModel function.
   *
   * This method:
   * 1. Checks if the configured DEFAULT_WORKFLOW_ID is valid and available
   * 2. If not available but in preferred list, keeps it (will be downloaded)
   * 3. If not valid, falls back to a sensible default from available workflows
   * 4. Ensures DEFAULT_WORKFLOW_ID is moved to front of preferred list if present
   *
   * @param availableWorkflows - List of currently available workflow IDs
   * @param context - Context string for logging (e.g., 'startup', 'configuration loading')
   * @returns Validation result with the final workflow ID
   */
  validateAndUpdateDefaultWorkflow(
    availableWorkflows: WorkflowId[],
    context = 'validation'
  ): DefaultWorkflowValidationResult {
    const originalDefaultId = this.workerConfig.defaultWorkflowId;
    const allTargetWorkflows = this.getTargetWorkflows();

    // If no DEFAULT_WORKFLOW_ID was configured, select one automatically
    if (!originalDefaultId) {
      const selectedDefault = this.selectFallbackWorkflow(availableWorkflows, allTargetWorkflows);
      if (selectedDefault) {
        this.defaultWorkflowId = selectedDefault;
        logger.info(`DEFAULT_WORKFLOW_ID auto-selected: ${selectedDefault}`);
        return {
          success: true,
          workflowId: selectedDefault,
          originalWorkflowId: null,
          wasUpdated: false,
          reason: 'Auto-selected (no DEFAULT_WORKFLOW_ID configured)',
        };
      }
      return {
        success: false,
        workflowId: null,
        originalWorkflowId: null,
        wasUpdated: false,
        reason: 'No workflows available for auto-selection',
      };
    }

    // Check if DEFAULT_WORKFLOW_ID is in the available workflows
    if (availableWorkflows.includes(originalDefaultId as WorkflowId)) {
      this.defaultWorkflowId = originalDefaultId as WorkflowId;
      this.reorderPreferredWorkflowsWithDefaultFirst();
      return {
        success: true,
        workflowId: this.defaultWorkflowId,
        originalWorkflowId: originalDefaultId,
        wasUpdated: false,
      };
    }

    // Check if DEFAULT_WORKFLOW_ID is in the target/preferred list (will be downloaded)
    if (allTargetWorkflows.includes(originalDefaultId as WorkflowId)) {
      this.defaultWorkflowId = originalDefaultId as WorkflowId;
      this.reorderPreferredWorkflowsWithDefaultFirst();
      logger.info(
        `DEFAULT_WORKFLOW_ID "${originalDefaultId}" is not currently available ` +
        `but is in target workflows - will be downloaded`
      );
      return {
        success: true,
        workflowId: this.defaultWorkflowId,
        originalWorkflowId: originalDefaultId,
        wasUpdated: false,
        reason: 'Not available yet but will be downloaded',
      };
    }

    // DEFAULT_WORKFLOW_ID is not valid - need to fall back
    logger.warn(
      `DEFAULT_WORKFLOW_ID "${originalDefaultId}" is not valid during ${context}. ` +
      `Available workflows: ${allTargetWorkflows.join(', ')}`
    );

    const fallbackWorkflow = this.selectFallbackWorkflow(availableWorkflows, allTargetWorkflows);
    if (fallbackWorkflow) {
      this.defaultWorkflowId = fallbackWorkflow;
      logger.warn(`DEFAULT_WORKFLOW_ID updated from "${originalDefaultId}" to "${fallbackWorkflow}"`);
      return {
        success: true,
        workflowId: fallbackWorkflow,
        originalWorkflowId: originalDefaultId,
        wasUpdated: true,
        reason: `Original "${originalDefaultId}" not valid, fell back to "${fallbackWorkflow}"`,
      };
    }

    logger.error(
      `DEFAULT_WORKFLOW_ID "${originalDefaultId}" is not valid and no fallback workflows available`
    );
    return {
      success: false,
      workflowId: null,
      originalWorkflowId: originalDefaultId,
      wasUpdated: false,
      reason: 'No valid workflows available',
    };
  }

  /**
   * Select a fallback workflow when DEFAULT_WORKFLOW_ID is not set or invalid.
   * Priority order:
   * 1. z_image_turbo_bf16 (fastest, smallest - good for quick warmup)
   * 2. First available workflow from preferred list (if set)
   * 3. First available workflow from any target workflows
   */
  private selectFallbackWorkflow(
    availableWorkflows: WorkflowId[],
    allTargetWorkflows: WorkflowId[]
  ): WorkflowId | null {
    // Preferred fallback order (fastest/smallest first)
    const fallbackPreferences: WorkflowId[] = [
      'z_image_turbo_bf16',
      'wan_v2.2-14b-fp8_t2v',
      'wan_v2.2-14b-fp8_i2v',
      'wan_v2.2-14b-fp8_t2v_lightx2v',
      'wan_v2.2-14b-fp8_i2v_lightx2v',
    ];

    // First, try to find a preferred fallback that's available
    for (const preferred of fallbackPreferences) {
      if (availableWorkflows.includes(preferred)) {
        return preferred;
      }
    }

    // If preferred workflows are set, try those first
    if (this.preferredWorkflows && this.preferredWorkflows.length > 0) {
      const preferredAndAvailable = this.preferredWorkflows.filter(
        w => availableWorkflows.includes(w)
      );
      if (preferredAndAvailable.length > 0) {
        return preferredAndAvailable[0];
      }
    }

    // Fall back to first available workflow
    if (availableWorkflows.length > 0) {
      return availableWorkflows[0];
    }

    // No available workflows, try first target workflow (will be downloaded)
    for (const preferred of fallbackPreferences) {
      if (allTargetWorkflows.includes(preferred)) {
        return preferred;
      }
    }

    return allTargetWorkflows.length > 0 ? allTargetWorkflows[0] : null;
  }

  /**
   * Reorder preferred workflows to put DEFAULT_WORKFLOW_ID first.
   * This ensures the default workflow's models are downloaded first.
   * Similar to automatic-query's behavior with DEFAULT_MODEL_ID and PREFERRED_MODEL_IDS.
   */
  private reorderPreferredWorkflowsWithDefaultFirst(): void {
    if (!this.defaultWorkflowId || !this.preferredWorkflows) {
      return;
    }

    if (this.preferredWorkflows.includes(this.defaultWorkflowId)) {
      // Move DEFAULT_WORKFLOW_ID to the front of the array
      const reorderedWorkflows = [
        this.defaultWorkflowId,
        ...this.preferredWorkflows.filter(id => id !== this.defaultWorkflowId),
      ];
      this.preferredWorkflows = reorderedWorkflows;
      logger.info(
        `Valid PREFERRED_WORKFLOW_IDS (reordered with DEFAULT_WORKFLOW_ID first): ` +
        `${reorderedWorkflows.join(', ')}`
      );
    }
  }

  /**
   * Get missing files for the default workflow specifically.
   * Used to prioritize downloading the default workflow's models first.
   */
  getMissingFilesForDefaultWorkflow(comfyRoot: string): ModelFileDescriptor[] {
    if (!this.defaultWorkflowId) {
      return [];
    }
    return this.getMissingFiles(comfyRoot, [this.defaultWorkflowId]);
  }

  /**
   * Get missing files grouped by workflow, with prioritized workflow first.
   * Priority order:
   * 1. DEFAULT_WORKFLOW_ID (if set via env var)
   * 2. priorityWorkflowId (if provided, e.g., from last completed workflow)
   * 3. z_image_turbo_bf16 (fastest, smallest - good for quick warmup)
   * 4. Other workflows (all files for each workflow grouped together)
   *
   * This ensures:
   * - The prioritized workflow becomes available as quickly as possible
   * - All files for one workflow download before starting another workflow
   * - Shared files are assigned to the prioritized workflow (so it completes first)
   */
  getMissingFilesPrioritized(comfyRoot: string, priorityWorkflowId?: WorkflowId | null): ModelFileDescriptor[] {
    const targetWorkflows = this.getTargetWorkflows();
    const downloadedModels = this.checkDownloadedModels(comfyRoot);

    // Determine which workflow to prioritize
    let workflowToPrioritize: WorkflowId | null = null;

    // 1. Use DEFAULT_WORKFLOW_ID if set and in target workflows
    if (this.defaultWorkflowId && targetWorkflows.includes(this.defaultWorkflowId)) {
      workflowToPrioritize = this.defaultWorkflowId;
    }
    // 2. Use provided priority workflow (e.g., last completed) if no default and it's in target workflows
    else if (priorityWorkflowId && targetWorkflows.includes(priorityWorkflowId)) {
      workflowToPrioritize = priorityWorkflowId;
    }
    // 3. Fall back to Z-Image Turbo (fastest, smallest - good for quick warmup) if it's in target workflows
    else if (targetWorkflows.includes('z_image_turbo_bf16')) {
      workflowToPrioritize = 'z_image_turbo_bf16';
    }

    // Build priority-ordered workflow list: prioritized workflow first, then others
    // This ensures shared files get assigned to the prioritized workflow
    const orderedWorkflows: WorkflowId[] = [];
    if (workflowToPrioritize) {
      orderedWorkflows.push(workflowToPrioritize);
    }
    for (const workflowId of targetWorkflows) {
      if (workflowId !== workflowToPrioritize) {
        orderedWorkflows.push(workflowId);
      }
    }

    // Group missing files by workflow, iterating in priority order
    // This ensures the prioritized workflow gets all its files (including shared ones)
    const filesByWorkflow = new Map<WorkflowId, ModelFileDescriptor[]>();
    const seen = new Set<string>();

    for (const workflowId of orderedWorkflows) {
      const files = this.getRequiredFilesForWorkflow(workflowId);
      const missingForWorkflow: ModelFileDescriptor[] = [];

      for (const file of files) {
        if (!seen.has(file.tensorFile) && !downloadedModels.get(file.tensorFile)) {
          seen.add(file.tensorFile);
          missingForWorkflow.push(file);
        }
      }

      if (missingForWorkflow.length > 0) {
        filesByWorkflow.set(workflowId, missingForWorkflow);
      }
    }

    // Build final ordered list (already in correct order from orderedWorkflows)
    const ordered: ModelFileDescriptor[] = [];
    for (const workflowId of orderedWorkflows) {
      if (filesByWorkflow.has(workflowId)) {
        ordered.push(...filesByWorkflow.get(workflowId)!);
      }
    }

    return ordered;
  }
}
