import os from 'node:os';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import si from 'systeminformation';
import { logger } from './logger.js';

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
}

let cachedHardwareInfo: HardwareInfo | null = null;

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

/**
 * Get GPU info from nvidia-smi if available.
 */
async function getGpuInfoFromNvidiaSmi(): Promise<{ gpuBrand: string | null; vramGB: number | null }> {
  try {
    const { stdout } = await asyncExec(
      'nvidia-smi --query-gpu=gpu_name,memory.total --format=csv,noheader,nounits'
    );
    if (stdout) {
      const lines = stdout.trim().split('\n');
      if (lines.length > 0) {
        const parts = lines[0].split(',');
        if (parts.length >= 2) {
          const gpuName = parts[0].trim();
          const vramMB = parseInt(parts[1].trim(), 10);
          if (!Number.isNaN(vramMB)) {
            const vramGB = Math.round(vramMB / 1024);
            logger.info(`nvidia-smi GPU info: ${gpuName}, ${vramGB}GB VRAM`);
            return { gpuBrand: gpuName, vramGB };
          }
        }
      }
    }
  } catch (error: any) {
    logger.debug(`nvidia-smi not available: ${error?.message}`);
  }
  return { gpuBrand: null, vramGB: null };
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

    // Try nvidia-smi for more accurate GPU info
    const nvidiaSmiInfo = await getGpuInfoFromNvidiaSmi();
    if (nvidiaSmiInfo.gpuBrand) {
      gpuBrand = nvidiaSmiInfo.gpuBrand;
      vramGB = nvidiaSmiInfo.vramGB;
    } else if (gpuInfo.controllers[0]?.vram) {
      vramGB = Math.round(gpuInfo.controllers[0].vram / 1024);
    }

    // Build user agent string matching Sogni format
    const isWSL2 = isRunningOnWSL2();
    const platform = process.platform === 'win32'
      ? `Windows ${os.release()}`
      : isWSL2
        ? `WSL2: ${osInfo.distro} ${osInfo.release}`
        : `${osInfo.distro} ${osInfo.release}`;

    cachedHardwareInfo = {
      hasANE: false,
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
    };

    logger.info(`Hardware: ${cachedHardwareInfo.cpuBrand}, ${gpuBrand}, ${vramGB || '?'}GB VRAM`);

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

