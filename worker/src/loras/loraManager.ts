import fs from 'node:fs';
import path from 'node:path';
import axios from 'axios';
import { logger } from '../logger.js';
import { ModelDownloadManager, DownloadResult } from '../models/downloadManager.js';
import { getHttpsAgent } from '../utils/httpClient.js';
import { WorkerConfig } from '../config.js';

/**
 * LoRA file descriptor from the API.
 */
export interface LoraFile {
  tensorFile: string;
  destinationFolder: string;
  tensorDownload: string;
  bytes: number;
  sha256?: string;
}

/**
 * LoRA descriptor from the API.
 */
export interface LoraDescriptor {
  loraId: string;
  name: string;
  description: string;
  files: LoraFile[];
}

/**
 * LoRA config response from the API.
 */
export interface LoraConfig {
  lastUpdated?: string;
  loras: Record<string, LoraDescriptor[]>;
}

/**
 * LoRA Manager
 *
 * Handles runtime LoRA downloads with:
 * - Fetching LoRA configuration from Sogni API
 * - Checking if LoRAs are already downloaded
 * - Downloading LoRAs on-demand
 * - Tracking available LoRAs by base model
 */
export class LoraManager {
  private readonly config: WorkerConfig;
  private readonly downloadManager: ModelDownloadManager;
  private loraConfig: LoraConfig | null = null;
  private configFetchPromise: Promise<LoraConfig | null> | null = null;

  constructor(config: WorkerConfig, downloadManager: ModelDownloadManager) {
    this.config = config;
    this.downloadManager = downloadManager;
  }

  /**
   * Fetch LoRA configuration from the API.
   * Caches the result and prevents duplicate fetches.
   */
  async fetchLoraConfig(): Promise<LoraConfig | null> {
    // Return cached config if available
    if (this.loraConfig) {
      return this.loraConfig;
    }

    // Prevent duplicate fetches
    if (this.configFetchPromise) {
      return this.configFetchPromise;
    }

    this.configFetchPromise = this.doFetchLoraConfig();

    try {
      this.loraConfig = await this.configFetchPromise;
      return this.loraConfig;
    } finally {
      this.configFetchPromise = null;
    }
  }

  private async doFetchLoraConfig(): Promise<LoraConfig | null> {
    const url = `${this.config.sogniHosts.api}/v1/worker/config/comfy/loras`;

    try {
      //logger.info(`Fetching LoRA config from: ${url}`);

      const response = await axios.get(url, {
        timeout: 30000,
        httpsAgent: getHttpsAgent(),
        headers: {
          'User-Agent': 'SogniWorker/1.0',
        },
      });

      if (response.data?.status === 'success' && response.data?.data) {
        const config = response.data.data as LoraConfig;
        const loraCount = Object.values(config.loras).reduce(
          (sum, loras) => sum + loras.length,
          0
        );
        // logger.info(`Loaded LoRA config: ${loraCount} LoRAs across ${Object.keys(config.loras).length} models`);
        return config;
      }

      logger.warn('LoRA config response did not contain expected data');
      return null;
    } catch (error: any) {
      logger.error(`Failed to fetch LoRA config: ${error?.message}`);
      return null;
    }
  }

  /**
   * Get available LoRAs for a base model.
   */
  async getLorasForModel(baseModelId: string): Promise<LoraDescriptor[]> {
    const config = await this.fetchLoraConfig();
    if (!config) {
      return [];
    }

    return config.loras[baseModelId] || [];
  }

  /**
   * Check if a LoRA is already downloaded.
   */
  isLoraDownloaded(baseModelId: string, loraId: string): boolean {
    if (!this.loraConfig) {
      return false;
    }

    const loras = this.loraConfig.loras[baseModelId];
    if (!loras) {
      return false;
    }

    const lora = loras.find(l => l.loraId === loraId);
    if (!lora) {
      return false;
    }

    // Check if all files exist
    return lora.files.every(file => {
      const destFolder = file.destinationFolder.replace(/^ComfyUI[\\/]/, '');
      const filePath = path.join(this.config.comfyRoot, destFolder, file.tensorFile);
      return fs.existsSync(filePath);
    });
  }

  /**
   * Ensure a LoRA is available, downloading if necessary.
   * Returns the paths to the downloaded LoRA files.
   */
  async ensureLoraAvailable(
    baseModelId: string,
    loraId: string
  ): Promise<{ success: boolean; paths: string[]; error?: string }> {
    // Check if LoRA downloads are enabled
    if (!this.config.enableLoraDownloads) {
      return {
        success: false,
        paths: [],
        error: 'LoRA downloads are disabled',
      };
    }

    // Fetch config if not already loaded
    const config = await this.fetchLoraConfig();
    if (!config) {
      return {
        success: false,
        paths: [],
        error: 'Failed to fetch LoRA configuration',
      };
    }

    // Find the LoRA
    const loras = config.loras[baseModelId];
    if (!loras) {
      return {
        success: false,
        paths: [],
        error: `No LoRAs found for model: ${baseModelId}`,
      };
    }

    const lora = loras.find(l => l.loraId === loraId);
    if (!lora) {
      return {
        success: false,
        paths: [],
        error: `LoRA not found: ${loraId} for model ${baseModelId}`,
      };
    }

    // Check if already downloaded
    const downloadedPaths: string[] = [];
    const filesToDownload: LoraFile[] = [];

    for (const file of lora.files) {
      const destFolder = file.destinationFolder.replace(/^ComfyUI[\\/]/, '');
      const filePath = path.join(this.config.comfyRoot, destFolder, file.tensorFile);

      if (fs.existsSync(filePath)) {
        logger.info(`LoRA file already exists: ${file.tensorFile}`);
        downloadedPaths.push(filePath);
      } else {
        filesToDownload.push(file);
      }
    }

    // Download missing files
    if (filesToDownload.length > 0) {
      logger.info(`Downloading ${filesToDownload.length} LoRA files for ${lora.name}...`);

      for (const file of filesToDownload) {
        const destFolder = file.destinationFolder.replace(/^ComfyUI[\\/]/, '');
        const filePath = path.join(this.config.comfyRoot, destFolder, file.tensorFile);

        // Ensure destination directory exists
        const destDir = path.dirname(filePath);
        if (!fs.existsSync(destDir)) {
          fs.mkdirSync(destDir, { recursive: true });
        }

        const result: DownloadResult = await this.downloadManager.downloadFile(
          file.tensorDownload,
          filePath,
          {
            filename: file.tensorFile,
            expectedSize: file.bytes,
            required: true,
          }
        );

        if (!result.success) {
          return {
            success: false,
            paths: downloadedPaths,
            error: `Failed to download LoRA file: ${file.tensorFile} - ${result.error}`,
          };
        }

        downloadedPaths.push(filePath);
      }

      logger.info(`Successfully downloaded LoRA: ${lora.name}`);
    }

    return {
      success: true,
      paths: downloadedPaths,
    };
  }

  /**
   * Get the filename(s) for a LoRA ID.
   * Returns the tensorFile names (without full path).
   */
  async getLoraFilenames(baseModelId: string, loraId: string): Promise<string[] | null> {
    const config = await this.fetchLoraConfig();
    if (!config) {
      return null;
    }

    const loras = config.loras[baseModelId];
    if (!loras) {
      return null;
    }

    const lora = loras.find(l => l.loraId === loraId);
    if (!lora) {
      return null;
    }

    return lora.files.map(file => file.tensorFile);
  }

  /**
   * Get the file paths for a LoRA (without downloading).
   * Returns null if the LoRA is not found.
   */
  getLoraFilePaths(baseModelId: string, loraId: string): string[] | null {
    if (!this.loraConfig) {
      return null;
    }

    const loras = this.loraConfig.loras[baseModelId];
    if (!loras) {
      return null;
    }

    const lora = loras.find(l => l.loraId === loraId);
    if (!lora) {
      return null;
    }

    return lora.files.map(file => {
      const destFolder = file.destinationFolder.replace(/^ComfyUI[\\/]/, '');
      return path.join(this.config.comfyRoot, destFolder, file.tensorFile);
    });
  }
}
