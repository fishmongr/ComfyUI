import os from 'node:os';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import si from 'systeminformation';
import { logger } from './logger.js';
import type { WorkflowId } from './types.js';

const asyncExec = promisify(exec);

export interface HardwareInfo {
  hasANE: boolean;
  cpuBrand: string;
  gpuBrand: string;
  vram: number | null;
  l2CacheSize: number | null;
  numberOfPhysicalCores: number;
  numberOfLogicalCores: number;
  cpuFrequency: number;
  ram: number;
  hostname: string;
  useragent: string;
  nvidiaDriverVersion: string | null;
  nvidiaCudaVersion: string | null;
}

let cachedHardwareInfo: HardwareInfo | null = null;

const LTX_V2V_WORKFLOW_IDS = new Set<WorkflowId>([
  'ltx23-22b-fp8_v2v_distilled',
  'ltx23-22b-fp8_v2v_dev',
  'ltx25-22b-int8_v2v_distilled',
  'ltx25-22b-int8_v2v_dev',
]);

/** DGX Spark/GB10 is the ARM worker image with no supported CUDA ONNX runtime. */
export function isDgxSparkGpu(gpuBrand: string): boolean {
  const normalizedBrand = gpuBrand.trim().toLowerCase();
  return /(?:^|[^a-z0-9])gb10(?:[^a-z0-9]|$)/.test(normalizedBrand)
    || normalizedBrand.includes('dgx spark');
}

/**
 * LTX V2V uses one public ID for all control/edit variants. Since the default
 * variant and canny/depth/pose require comfyui_controlnet_aux, Spark cannot
 * safely advertise the aggregate ID even though detailer/inpaint/outpaint do
 * not themselves need ONNX preprocessing.
 */
export function isWorkflowSupportedOnHardware(workflowId: WorkflowId, gpuBrand: string): boolean {
  return !(isDgxSparkGpu(gpuBrand) && LTX_V2V_WORKFLOW_IDS.has(workflowId));
}

export function filterWorkflowsForHardware(workflows: WorkflowId[], gpuBrand: string): WorkflowId[] {
  return workflows.filter((workflowId) => isWorkflowSupportedOnHardware(workflowId, gpuBrand));
}

/**
 * Detect if running in WSL2 on Windows.
 */
function isRunningOnWSL2(): boolean {
  try {
    const release = os.release().toLowerCase();
    return release.includes('microsoft') || release.includes('wsl');
  } catch {
    return false;
  }
}

/**
 * Detect if running inside a Docker container.
 */
export function isRunningInDocker(): boolean {
  try {
    const fs = require('fs');
    if (fs.existsSync('/.dockerenv')) {
      return true;
    }
    // Check cgroup for docker
    const cgroup = fs.readFileSync('/proc/1/cgroup', 'utf-8');
    return cgroup.includes('docker') || cgroup.includes('kubepods');
  } catch {
    return false;
  }
}

interface NvidiaSmiInfo {
  gpuBrand: string | null;
  vramGB: number | null;
  driverVersion: string | null;
  cudaVersion: string | null;
}

/**
 * Resolve NVIDIA VRAM without treating every unparseable nvidia-smi value as
 * unified memory. DGX Spark/GB10 is the only supported NVIDIA platform whose
 * memory.total is expected to be [N/A]; other GPUs must remain unknown so the
 * worker cannot over-advertise capacity and accept oversized jobs.
 */
export function resolveEffectiveNvidiaVramGB(
  gpuBrand: string,
  reportedVramGB: number | null,
  systemRamGB: number,
): number | null {
  if (reportedVramGB !== null) {
    return reportedVramGB;
  }

  return isDgxSparkGpu(gpuBrand) ? systemRamGB : null;
}

/**
 * Get GPU info from nvidia-smi if available.
 */
async function getGpuInfoFromNvidiaSmi(): Promise<NvidiaSmiInfo> {
  const result: NvidiaSmiInfo = {
    gpuBrand: null,
    vramGB: null,
    driverVersion: null,
    cudaVersion: null,
  };

  try {
    const { stdout } = await asyncExec(
      'nvidia-smi --query-gpu=gpu_name,memory.total,driver_version --format=csv,noheader,nounits'
    );
    if (stdout) {
      const lines = stdout.trim().split('\n');
      if (lines.length > 0) {
        const parts = lines[0].split(',');
        if (parts.length >= 3) {
          const gpuName = parts[0].trim();
          const vramMB = parseInt(parts[1].trim(), 10);
          const driverVersion = parts[2].trim();

          if (gpuName) {
            result.gpuBrand = gpuName;
          }
          if (!Number.isNaN(vramMB)) {
            result.vramGB = Math.round(vramMB / 1024);
          }
          if (driverVersion) {
            result.driverVersion = driverVersion;
          }

          logger.info(`nvidia-smi GPU info: ${gpuName}, ${result.vramGB}GB VRAM, driver ${driverVersion}`);
        }
      }
    }
  } catch (error: any) {
    logger.debug(`nvidia-smi not available: ${error?.message}`);
  }

  // Get CUDA version from nvidia-smi header output
  try {
    // nvidia-smi header shows CUDA version, parse it from full output
    const fullOutput = await asyncExec('nvidia-smi');
    const cudaMatch = fullOutput.stdout.match(/CUDA Version:\s*([0-9.]+)/);
    if (cudaMatch) {
      result.cudaVersion = cudaMatch[1];
      logger.info(`nvidia-smi CUDA version: ${result.cudaVersion}`);
    }
  } catch {
    // CUDA version extraction failed, that's okay
  }

  return result;
}

/**
 * Apple Silicon chip name (e.g. "Apple M3 Max"). sysctl is authoritative;
 * si.graphics() is only a fallback because it reports the chip name with a
 * null or meaningless vram figure for the integrated GPU.
 */
async function getAppleSiliconChipName(): Promise<string | null> {
  try {
    const { stdout } = await asyncExec('sysctl -n machdep.cpu.brand_string');
    const brand = stdout.trim();
    if (brand) {
      return brand;
    }
  } catch (error: any) {
    logger.debug(`sysctl machdep.cpu.brand_string not available: ${error?.message}`);
  }
  return null;
}

/**
 * Collect system hardware information.
 * Caches the result for subsequent calls.
 */
export async function getHardwareInfo(): Promise<HardwareInfo> {
  if (cachedHardwareInfo) {
    return cachedHardwareInfo;
  }

  try {
    const [memInfo, cpuInfo, osInfo, gpuInfo] = await Promise.all([
      si.mem(),
      si.cpu(),
      si.osInfo(),
      si.graphics(),
    ]);

    const ram = Math.round(memInfo.total / 1024 / 1024 / 1024);
    logger.info(`System info: ${osInfo.distro} ${osInfo.release}, ${ram}GB RAM`);

    // Get GPU info - prefer nvidia-smi for accuracy, fall back to systeminformation
    let gpuBrand = gpuInfo.controllers[0]?.model || 'Unknown';
    let vramGB: number | null = null;
    let nvidiaDriverVersion: string | null = null;
    let nvidiaCudaVersion: string | null = null;

    const isDarwin = process.platform === 'darwin';

    // Try nvidia-smi for more accurate GPU info (never present on macOS)
    const nvidiaSmiInfo = isDarwin ? null : await getGpuInfoFromNvidiaSmi();
    if (isDarwin) {
      // Apple Silicon has no dedicated VRAM: the GPU and ANE draw from the
      // same unified pool as the CPU, so, exactly like DGX Spark, system RAM
      // is the effective VRAM. si.graphics() lists the chip with a null or
      // meaningless vram figure here, so it is never trusted for capacity.
      gpuBrand = (await getAppleSiliconChipName()) || gpuBrand;
      vramGB = ram;
      logger.info(
        `Apple Silicon '${gpuBrand}' uses unified memory (no dedicated VRAM); ` +
        `using system RAM ${ram}GB as effective VRAM`
      );
    } else if (nvidiaSmiInfo?.gpuBrand) {
      gpuBrand = nvidiaSmiInfo.gpuBrand;
      vramGB = resolveEffectiveNvidiaVramGB(gpuBrand, nvidiaSmiInfo.vramGB, ram);
      nvidiaDriverVersion = nvidiaSmiInfo.driverVersion;
      nvidiaCudaVersion = nvidiaSmiInfo.cudaVersion;
      if (nvidiaSmiInfo.vramGB === null && vramGB !== null) {
        logger.info(
          `DGX Spark GPU '${gpuBrand}' reports no dedicated VRAM (unified memory); ` +
          `using system RAM ${ram}GB as effective VRAM`
        );
      } else if (nvidiaSmiInfo.vramGB === null) {
        logger.warn(
          `GPU '${gpuBrand}' returned an unparseable memory.total value; ` +
          'leaving VRAM unknown rather than assuming unified memory'
        );
      }
    } else if (gpuInfo.controllers[0]?.vram) {
      vramGB = Math.round(gpuInfo.controllers[0].vram / 1024);
    }

    // Build user agent string matching Sogni format
    const isWSL2 = isRunningOnWSL2();
    const platform = isDarwin
      ? `macOS ${os.release()}`
      : process.platform === 'win32'
        ? `Windows ${os.release()}`
        : isWSL2
          ? `WSL2: ${osInfo.distro} ${osInfo.release}`
          : `${osInfo.distro} ${osInfo.release}`;

    cachedHardwareInfo = {
      hasANE: isDarwin,
      cpuBrand: `${cpuInfo.manufacturer} ${cpuInfo.brand}`,
      gpuBrand,
      vram: vramGB,
      l2CacheSize: cpuInfo.cache?.l2 || null,
      numberOfPhysicalCores: cpuInfo.physicalCores,
      numberOfLogicalCores: cpuInfo.cores,
      cpuFrequency: cpuInfo.speed,
      ram,
      hostname: os.hostname(),
      useragent: platform,
      nvidiaDriverVersion,
      nvidiaCudaVersion,
    };

    const driverInfo = nvidiaDriverVersion ? `, driver ${nvidiaDriverVersion}` : '';
    const cudaInfo = nvidiaCudaVersion ? `, CUDA ${nvidiaCudaVersion}` : '';
    logger.info(`Hardware: ${cachedHardwareInfo.cpuBrand}, ${gpuBrand}, ${vramGB || '?'}GB VRAM${driverInfo}${cudaInfo}`);

    return cachedHardwareInfo;
  } catch (error: any) {
    logger.warn(`Failed to collect hardware info: ${error?.message}`);

    // Return minimal fallback info
    cachedHardwareInfo = {
      hasANE: false,
      cpuBrand: 'Unknown',
      gpuBrand: 'Unknown',
      vram: null,
      l2CacheSize: null,
      numberOfPhysicalCores: os.cpus().length,
      numberOfLogicalCores: os.cpus().length,
      cpuFrequency: os.cpus()[0]?.speed || 0,
      ram: Math.round(os.totalmem() / 1024 / 1024 / 1024),
      hostname: os.hostname(),
      useragent: `${process.platform} ${os.release()}`,
      nvidiaDriverVersion: null,
      nvidiaCudaVersion: null,
    };

    return cachedHardwareInfo;
  }
}

/**
 * Get network group info from environment (for cloud providers like Salad).
 */
export function getNetworkGroup(): {
  provider: string;
  group: string;
  id: string;
} | null {
  const provider = process.env.PROVIDER || process.env.SALAD_CONTAINER_GROUP_ID ? 'salad' : '';
  const group = process.env.SALAD_CONTAINER_GROUP_ID || process.env.CONTAINER_GROUP || '';
  const id = process.env.SALAD_MACHINE_ID || process.env.MACHINE_ID || '';

  if (provider || group || id) {
    return { provider, group, id };
  }
  return null;
}
