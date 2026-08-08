import fs from 'node:fs';
import path from 'node:path';
import axios from 'axios';
import { logger } from '../logger.js';
import { ModelDownloadManager, DownloadResult } from '../models/downloadManager.js';
import { ModelDownloadCapacityErrorCode } from '../utils/disk.js';
import { getHttpsAgent } from '../utils/httpClient.js';
import { WorkerConfig } from '../config.js';
import { verifyFileIntegrityMarkerSync } from '../utils/fileIntegrity.js';

/**
 * LoRA file descriptor from the API.
 */
export interface LoraFile {
  tensorFile: string;
  destinationFolder: string;
  tensorDownload: string;
  bytes: number;
  bytesExact?: boolean;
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

export interface LoraDownloadOptions {
  onProgress?: (downloaded: number, total: number) => void;
}

export interface LoraAvailabilityResult {
  success: boolean;
  paths: string[];
  error?: string;
  errorCode?: ModelDownloadCapacityErrorCode;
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
/**
 * How long a fetched LoRA catalog stays authoritative. Short enough that a
 * newly published LoRA reaches long-running workers on its own.
 */
const LORA_CONFIG_TTL_MS = 10 * 60 * 1000;

export class LoraManager {
  private readonly config: WorkerConfig;
  private readonly downloadManager: ModelDownloadManager;
  private loraConfig: LoraConfig | null = null;
  private loraConfigFetchedAt = 0;
  private configFetchPromise: Promise<LoraConfig | null> | null = null;

  constructor(config: WorkerConfig, downloadManager: ModelDownloadManager) {
    this.config = config;
    this.downloadManager = downloadManager;
  }

  /**
   * Fetch LoRA configuration from the API.
   * Caches the result and prevents duplicate fetches.
   */
  async fetchLoraConfig(options: { force?: boolean } = {}): Promise<LoraConfig | null> {
    const stale = Date.now() - this.loraConfigFetchedAt >= LORA_CONFIG_TTL_MS;
    if (this.loraConfig && !options.force && !stale) {
      return this.loraConfig;
    }

    // Prevent duplicate fetches
    if (this.configFetchPromise) {
      return this.configFetchPromise;
    }

    this.configFetchPromise = this.doFetchLoraConfig();

    try {
      const fetched = await this.configFetchPromise;
      // Keep the last good config if a refresh fails; a transient API blip
      // should not take away LoRAs the worker already knows about.
      if (fetched) {
        this.loraConfig = fetched;
        this.loraConfigFetchedAt = Date.now();
      }
      return this.loraConfig;
    } finally {
      this.configFetchPromise = null;
    }
  }

  /**
   * Resolve a LoRA, refetching the config once if the id is unknown.
   *
   * The config used to be cached for the process lifetime, so a worker that
   * started before a new LoRA was published would reject it forever with
   * "LoRA not found" until someone restarted the container. Newly added LoRAs
   * are exactly the ones artists try first, so a miss is the strongest possible
   * signal that the cache is stale: refresh and look again before failing.
   */
  private async findLora(baseModelId: string, loraId: string): Promise<LoraDescriptor | null> {
    for (const force of [false, true]) {
      const config = await this.fetchLoraConfig({ force });
      const lora = config?.loras[baseModelId]?.find((l) => l.loraId === loraId);
      if (lora) {
        if (force) {
          logger.info(`LoRA '${loraId}' resolved after refreshing a stale config cache`);
        }
        return lora;
      }
      if (!config) break;
    }
    return null;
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
   * Return the socket-advertisable LoRA basenames currently present under the
   * local LoRA root.
   *
   * Operator-managed files that are not in the Sogni catalog remain visible.
   * Once a basename is catalog-owned, however, it is advertised only when all
   * of its catalog declarations resolve to integrity-valid local files. The
   * socket inventory carries basenames rather than paths, so a custom file with
   * the same basename cannot safely override a failed catalog declaration.
   */
  listAdvertisableLocalLoraFilenames(): string[] {
    // Until the first authoritative catalog has loaded, there is no safe way to
    // distinguish an operator-managed LoRA from a catalog-owned file whose
    // integrity marker is missing or stale. Fail closed for socket routing. A
    // later successful fetch populates loraConfig, after which verified catalog
    // files and non-conflicting custom files are reported normally.
    if (!this.loraConfig) {
      return [];
    }

    const lorasRoot = path.resolve(this.config.comfyRoot, 'models', 'loras');
    const found = new Set<string>();
    const walk = (directory: string): void => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(directory, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const fullPath = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          walk(fullPath);
        } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.safetensors')) {
          found.add(entry.name);
        }
      }
    };
    walk(lorasRoot);

    const catalogFiles = new Map<string, Array<{ path: string; file: LoraFile }>>();
    for (const descriptors of Object.values(this.loraConfig.loras)) {
      for (const descriptor of descriptors) {
        for (const file of descriptor.files) {
          const destinationFolder = file.destinationFolder.replace(/^ComfyUI[\\/]/, '');
          const filePath = path.resolve(this.config.comfyRoot, destinationFolder, file.tensorFile);
          const relative = path.relative(lorasRoot, filePath);
          if (relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) {
            continue;
          }
          const records = catalogFiles.get(file.tensorFile) ?? [];
          records.push({ path: filePath, file });
          catalogFiles.set(file.tensorFile, records);
        }
      }
    }

    return [...found]
      .filter((filename) => {
        const records = catalogFiles.get(filename);
        if (!records) {
          return true;
        }
        return records.every(({ path: filePath, file }) =>
          verifyFileIntegrityMarkerSync(filePath, {
            expectedSize: file.bytes,
            expectedSizeExact: file.bytesExact,
            expectedSha256: file.sha256,
          }).valid,
        );
      })
      .sort();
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

    // Digest-bearing files are available only after the downloader has
    // verified them and recorded a marker tied to the current file stat.
    return lora.files.every(file => {
      const destFolder = file.destinationFolder.replace(/^ComfyUI[\\/]/, '');
      const filePath = path.join(this.config.comfyRoot, destFolder, file.tensorFile);
      return verifyFileIntegrityMarkerSync(filePath, {
        expectedSize: file.bytes,
        expectedSizeExact: file.bytesExact,
        expectedSha256: file.sha256,
      }).valid;
    });
  }

  /**
   * Ensure a LoRA is available, downloading if necessary.
   * Returns the paths to the downloaded LoRA files.
   */
  async ensureLoraAvailable(
    baseModelId: string,
    loraId: string,
    options: LoraDownloadOptions = {},
  ): Promise<LoraAvailabilityResult> {
    // Resolves against a refreshed config when the id is unknown, so a LoRA
    // published after this worker booted does not fail forever.
    const lora = await this.findLora(baseModelId, loraId);
    if (!lora) {
      const config = await this.fetchLoraConfig();
      return {
        success: false,
        paths: [],
        error: !config
          ? 'Failed to fetch LoRA configuration'
          : `LoRA not found: ${loraId} for model ${baseModelId}`,
      };
    }

    // Check if already downloaded
    const downloadedPaths: string[] = [];
    const filesToDownload: LoraFile[] = [];

    for (const file of lora.files) {
      const destFolder = file.destinationFolder.replace(/^ComfyUI[\\/]/, '');
      const filePath = path.join(this.config.comfyRoot, destFolder, file.tensorFile);

      if (fs.existsSync(filePath)) {
        const result = await this.downloadManager.downloadFile(
          file.tensorDownload,
          filePath,
          {
            filename: file.tensorFile,
            expectedSize: file.bytes,
            expectedSizeExact: file.bytesExact,
            expectedSha256: file.sha256,
            required: true,
          },
        );
        if (!result.success) {
          return {
            success: false,
            paths: downloadedPaths,
            error: `Existing LoRA file failed integrity verification: ${file.tensorFile} - ${result.error}`,
            errorCode: result.errorCode,
          };
        }
        downloadedPaths.push(filePath);
      } else {
        filesToDownload.push(file);
      }
    }

    // Download missing files
    if (filesToDownload.length > 0) {
      // Cached-only workers must still resolve logical LoRA IDs and serve files
      // already on disk. Gate only the missing-file write, not catalog lookup or
      // cached-file discovery.
      if (!this.config.enableLoraDownloads) {
        return {
          success: false,
          paths: downloadedPaths,
          error:
            `LoRA downloads are disabled and ${filesToDownload.length} required file(s) are not cached: ` +
            filesToDownload.map((file) => file.tensorFile).join(', '),
        };
      }

      logger.info(`Downloading ${filesToDownload.length} LoRA files for ${lora.name}...`);
      const totalBytes = filesToDownload.reduce((sum, file) => sum + Math.max(0, file.bytes || 0), 0);
      let completedBytes = 0;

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
            expectedSizeExact: file.bytesExact,
            expectedSha256: file.sha256,
            required: true,
            onProgress: (downloaded, fileTotal) => {
              const effectiveTotal = totalBytes || fileTotal;
              options.onProgress?.(completedBytes + downloaded, effectiveTotal);
            },
          }
        );

        if (!result.success) {
          return {
            success: false,
            paths: downloadedPaths,
            error: `Failed to download LoRA file: ${file.tensorFile} - ${result.error}`,
            errorCode: result.errorCode,
          };
        }

        downloadedPaths.push(filePath);
        completedBytes += Math.max(0, file.bytes || 0);
        options.onProgress?.(completedBytes, totalBytes || completedBytes);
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
    const lora = await this.findLora(baseModelId, loraId);
    return lora ? lora.files.map((file) => file.tensorFile) : null;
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
