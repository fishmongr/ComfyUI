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
  required: boolean;
  workflows: string[];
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
export interface WanWorkflowConfig {
  lastUpdated: string;
  downloads: Record<string, DownloadGroup>;
  workflowDependencies: Record<string, string[]>;
}

/**
 * Tracks which workflows are available based on downloaded models.
 */
export class WorkflowConfigLoader {
  private config: WanWorkflowConfig | null = null;
  private availableWorkflows: Set<WorkflowId> = new Set();
  private preferredWorkflows: WorkflowId[] | null = null;

  constructor(
    private readonly workerConfig: WorkerConfig,
  ) {
    // Parse PREFERRED_WORKFLOW_IDS from environment
    const preferred = process.env.PREFERRED_WORKFLOW_IDS;
    if (preferred) {
      this.preferredWorkflows = preferred.split(',').map(id => id.trim()) as WorkflowId[];
      logger.info(`PREFERRED_WORKFLOW_IDS loaded: ${this.preferredWorkflows.join(', ')}`);
    } else {
      logger.info('PREFERRED_WORKFLOW_IDS not set, will use all available workflows');
    }
  }

  /**
   * Load workflow configuration from the Sogni API.
   */
  async loadConfiguration(retryCount = 0): Promise<WanWorkflowConfig> {
    const configUrl = `${this.workerConfig.sogniHosts.api}/v1/worker/config/wan22`;

    try {
      logger.info(`Loading Wan 2.2 configuration from: ${configUrl}`);
      const response = await axios.get(configUrl, { timeout: 30000 });

      if (response.data.status !== 'success') {
        throw new Error(`API returned status: ${response.data.status}`);
      }

      this.config = response.data.data as WanWorkflowConfig;
      logger.info(`Wan 2.2 configuration loaded (lastUpdated: ${this.config.lastUpdated})`);

      // Validate preferred workflows against available ones
      this.validatePreferredWorkflows();

      return this.config;
    } catch (error: any) {
      logger.error(`Failed to load Wan 2.2 configuration (attempt ${retryCount + 1}): ${error?.message}`);

      if (retryCount < 2) {
        logger.info('Retrying configuration load in 10 seconds...');
        await new Promise(resolve => setTimeout(resolve, 10000));
        return this.loadConfiguration(retryCount + 1);
      }

      throw new Error('Failed to load Wan 2.2 configuration after 3 attempts');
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
      logger.error(`Invalid PREFERRED_WORKFLOW_IDS found and will be skipped: ${invalidWorkflows.join(', ')}`);
      logger.info(`Available workflows: ${availableInConfig.join(', ')}`);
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
        const localPath = path.join(comfyRoot, file.destinationFolder, file.tensorFile);
        const exists = fs.existsSync(localPath);
        status.set(file.tensorFile, exists);
      }
    }

    return status;
  }

  /**
   * Determine which workflows are available based on downloaded models.
   * Only warns about missing models for workflows we actually want to support.
   */
  updateAvailableWorkflows(comfyRoot: string): WorkflowId[] {
    if (!this.config) {
      throw new Error('Configuration not loaded');
    }

    const downloadedModels = this.checkDownloadedModels(comfyRoot);
    this.availableWorkflows.clear();

    // Determine which workflows to check - either preferred or all
    const workflowsToCheck = this.preferredWorkflows
      ? this.preferredWorkflows
      : Object.keys(this.config.workflowDependencies) as WorkflowId[];

    for (const workflowId of workflowsToCheck) {
      const requiredFiles = this.getRequiredFilesForWorkflow(workflowId);
      const missingFiles = requiredFiles.filter(
        f => f.required && !downloadedModels.get(f.tensorFile)
      );

      if (missingFiles.length === 0) {
        this.availableWorkflows.add(workflowId);
      } else {
        // Only warn about missing models for workflows we care about
        for (const file of missingFiles) {
          logger.warn(`Missing required model for ${workflowId}: ${file.tensorFile}`);
        }
      }
    }

    const available = Array.from(this.availableWorkflows);
    logger.info(`Available workflows: ${available.length > 0 ? available.join(', ') : '(none)'}`);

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
   * Get files that need to be downloaded for a set of workflows.
   */
  getMissingFiles(comfyRoot: string, workflowIds?: WorkflowId[]): ModelFileDescriptor[] {
    if (!this.config) {
      throw new Error('Configuration not loaded');
    }

    const targetWorkflows = workflowIds || this.getAllWorkflowIds();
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
}

