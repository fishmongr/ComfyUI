import axios from 'axios';
import fs from 'node:fs';
import path from 'node:path';
import { WorkflowId } from '../types.js';
import { logger } from '../logger.js';
import { WorkerConfig } from '../config.js';

/**
 * Model file descriptor from the Sogni API config.
 */
export interface ModelFileDescriptor {
  tensorFile: string;
  destinationFolder: string;
  tensorDownload: string;
  bytes: number;
  sha256?: string;
  description?: string;
}

/**
 * Download group from the Sogni API config.
 */
export interface DownloadGroup {
  description: string;
  files: ModelFileDescriptor[];
}

/**
 * Workflow configuration from the Sogni API.
 */
export interface WorkflowConfig {
  lastUpdated: string;
  downloads: Record<string, DownloadGroup>;
  workflowDependencies: Record<string, string[]>;
}

/**
 * Tracks which workflows are available based on downloaded models.
 */
export class WorkflowConfigLoader {
  private config: WorkflowConfig | null = null;
  private availableWorkflows: Set<WorkflowId> = new Set();
  private preferredWorkflows: WorkflowId[] | null = null;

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
  }

  /**
   * Load workflow configuration from the Sogni API.
   */
  async loadConfiguration(retryCount = 0): Promise<WorkflowConfig> {
    const configUrl = `${this.workerConfig.sogniHosts.api}/v1/worker/config/comfy`;

    try {
      logger.info(`Loading workflow configuration from: ${configUrl}`);
      const response = await axios.get(configUrl, { timeout: 30000 });

      if (response.data.status !== 'success') {
        throw new Error(`API returned status: ${response.data.status}`);
      }

      this.config = response.data.data as WorkflowConfig;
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
   * Get the list of workflows to support (preferred or all).
   */
  getTargetWorkflows(): WorkflowId[] {
    if (!this.config) {
      return [];
    }
    return this.preferredWorkflows || Object.keys(this.config.workflowDependencies) as WorkflowId[];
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

    for (const [, group] of Object.entries(this.config.downloads)) {
      for (const file of group.files) {
        const localPath = this.getLocalPath(comfyRoot, file);
        const exists = fs.existsSync(localPath);
        status.set(file.tensorFile, exists);
      }
    }

    return status;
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
          logger.warn(`Missing required model for ${workflowId}: ${file.tensorFile}`);
        }
      }
    }

    const available = Array.from(this.availableWorkflows);
    if (available.length > 0) {
      logger.info(`Available workflows (${available.length}):\n  - ${available.join('\n  - ')}`);
    } else {
      logger.info('Available workflows: (none)');
    }

    return available;
  }

  /**
   * Check if a specific workflow is available.
   */
  isWorkflowAvailable(workflowId: WorkflowId): boolean {
    return this.availableWorkflows.has(workflowId);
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
}
