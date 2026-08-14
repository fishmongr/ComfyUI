/**
 * NVIDIA NGX runtime detection.
 *
 * RTX Video Super Resolution runs through NGX. libnvidia-container only mounts
 * the NGX driver library into a container when NVIDIA_DRIVER_CAPABILITIES
 * includes `ngx`; `compute,utility` is not enough, and neither is adding
 * `graphics` or `video`.
 *
 * The failure mode without it is unhelpfully late: `import nvvfx` still
 * succeeds and the node registers normally, so the workflow looks healthy at
 * startup. Only NvVFX_Load fails, once per job, with "The effect has not been
 * properly initialized" (-12) - after the artist has already been charged.
 *
 * This matters on update rather than on install. The installer replaces
 * worker-generator.sh but does not regenerate a worker's existing
 * docker-compose file, so a node that pulls a VSR-capable image while keeping
 * a compose file written before the capability was added would advertise the
 * model and then fail every job sent to it. Detect the runtime up front and
 * simply do not advertise instead.
 */
import fs from 'node:fs';

/**
 * Locations libnvidia-container / the driver installer use for the NGX
 * library. Covers Debian/Ubuntu multiarch, RPM-style lib64, and the WSL2
 * driver passthrough mount.
 */
const NGX_LIBRARY_PATHS = [
  '/usr/lib/x86_64-linux-gnu/libnvidia-ngx.so.1',
  '/usr/lib/aarch64-linux-gnu/libnvidia-ngx.so.1',
  '/usr/lib64/libnvidia-ngx.so.1',
  '/usr/lib/wsl/lib/libnvidia-ngx.so.1',
];

let cached: boolean | null = null;

/** True when the NGX driver runtime is visible to this process. */
export function hasNgxRuntime(): boolean {
  if (cached === null) {
    cached = NGX_LIBRARY_PATHS.some((candidate) => fs.existsSync(candidate));
  }
  return cached;
}

/** Workflows that cannot run without the NGX runtime. */
export function workflowRequiresNgx(workflowId: string): boolean {
  return workflowId === 'rtx_vsr_pro';
}

/** Test seam: forget any cached probe result. */
export function resetNgxRuntimeCache(): void {
  cached = null;
}
