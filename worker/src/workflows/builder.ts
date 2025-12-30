import { randomInt } from 'node:crypto';
import { SogniJobPayload } from '../types.js';
import {
  NodeFieldRef,
  WorkflowTemplateInstance,
  WorkflowTemplateDescriptor,
} from './templateManager.js';

/**
 * Generate a random seed for ComfyUI.
 * Uses the same range as automatic-query (0 to 2^32-1).
 */
function getRandomSeed(): number {
  return Math.floor(Math.random() * 4294967296);
}

export interface AssetMap {
  [key: string]: {
    path: string;
    mimeType?: string;
  };
}

export interface BuildResult {
  prompt: Record<string, unknown>;
  seed: number;
  frames: number;
  /** Number of diffusion steps (validated and defaulted) */
  steps: number;
  /** Final output FPS (may be doubled if interpolation is enabled) */
  outputFps: number;
  /** Whether FILM interpolation was applied */
  interpolated: boolean;
}

export interface BuildOptions {
  /**
   * If true, skip the manifest limits (min/max clamping).
   * Used for warmup jobs that need minimal frames.
   */
  skipLimits?: boolean;
}

/**
 * Supported interpolation methods.
 * - 'film': FILM VFI - doubles frame rate (16fps -> 32fps)
 * - 'rife': RIFE VFI - alternative interpolation method
 * - 'none': No interpolation
 */
export type InterpolationMethod = 'film' | 'rife' | 'none';

/**
 * Native/base fps for video generation models.
 * Most video models (Wan 2.2, etc.) generate at 16fps natively.
 * Higher fps requires frame interpolation (FILM/RIFE) to maintain video duration.
 */
const NATIVE_FPS = 16;

export function buildWorkflowPrompt(
  job: SogniJobPayload,
  template: WorkflowTemplateInstance,
  assets: AssetMap,
  options: BuildOptions = {},
): BuildResult {
  const graph = clone(template.graph);
  const defaults = (template.descriptor.metadata?.defaults as Record<string, number | string>) || {};
  const limits = options.skipLimits ? {} : (template.descriptor.limits || {});

  // DEBUG: Log all input dimensions
  console.log(`[DEBUG] buildWorkflowPrompt: jobID=${job.jobID}, workflowId=${job.workflowId}`);
  console.log(`[DEBUG] Client params: width=${job.clientParams.width}, height=${job.clientParams.height}`);
  console.log(`[DEBUG] Defaults: width=${defaults.width}, height=${defaults.height}`);
  console.log(`[DEBUG] Limits: width=${JSON.stringify(limits.width)}, height=${JSON.stringify(limits.height)}`);

  const rawWidth = job.clientParams.width ?? (defaults.width as number) ?? 640;
  const rawHeight = job.clientParams.height ?? (defaults.height as number) ?? 640;

  console.log(`[DEBUG] Raw dimensions before clamping: ${rawWidth}x${rawHeight}`);

  const width = clamp(rawWidth, limits.width);
  const height = clamp(rawHeight, limits.height);

  console.log(`[DEBUG] Dimensions after clamping: ${width}x${height}`);

  // Safely get default dimensions from template
  const widthParam2 = template.descriptor.parameters?.width;
  const heightParam2 = template.descriptor.parameters?.height;
  const widthNodeId2 = Array.isArray(widthParam2) ? widthParam2[0]?.node : widthParam2?.node;
  const heightNodeId2 = Array.isArray(heightParam2) ? heightParam2[0]?.node : heightParam2?.node;
  const defaultWidth = widthNodeId2 && graph[widthNodeId2] ? (graph[widthNodeId2] as any).inputs?.width : 'unknown';
  const defaultHeight = heightNodeId2 && graph[heightNodeId2] ? (graph[heightNodeId2] as any).inputs?.height : 'unknown';
  console.log(`[DEBUG] Workflow template default dimensions: ${defaultWidth}x${defaultHeight}`);
  const frames = clamp(
    job.clientParams.frames ?? (defaults.frames as number) ?? 81,
    limits.frames,
  );
  const shift = pickNumber(job, ['shift', 'samplingShift']) ?? (defaults.shift as number) ?? 8;
  const requestedFps = pickNumber(job, ['fps', 'frameRate']) ?? (defaults.fps as number) ?? NATIVE_FPS;

  // Handle seed: -1 means "generate random seed" (matching automatic-query behavior)
  let seed = pickNumber(job, ['seed']);
  if (seed === undefined || seed === null || seed === -1) {
    seed = getRandomSeed();
  }

  // Determine interpolation method:
  // 1. Explicit interpolation parameter takes precedence
  // 2. Auto-enable FILM when requested fps > native fps (industry standard behavior)
  //    This maintains video duration: 81 frames @ 16fps = 5s, doubled to ~161 frames @ 32fps = 5s
  // 3. 'none' explicitly disables interpolation even if fps > native
  const explicitInterpolation = job.clientParams.interpolation as InterpolationMethod | undefined;
  let interpolationMethod: InterpolationMethod;
  let shouldInterpolate: boolean;

  if (explicitInterpolation === 'none') {
    // Explicit 'none' - no interpolation, use requested fps directly (may shorten video)
    interpolationMethod = 'none';
    shouldInterpolate = false;
  } else if (explicitInterpolation === 'film' || explicitInterpolation === 'rife') {
    // Explicit interpolation method requested
    interpolationMethod = explicitInterpolation;
    shouldInterpolate = true;
  } else if (requestedFps > NATIVE_FPS) {
    // Auto-enable FILM when fps > native (e.g., 32fps requested, native is 16fps)
    // This is industry standard: interpolate frames to increase fps while maintaining duration
    interpolationMethod = 'film';
    shouldInterpolate = true;
  } else {
    // No interpolation needed
    interpolationMethod = 'none';
    shouldInterpolate = false;
  }

  // Calculate generation fps and output fps:
  // - Generation always happens at native fps (model's native rate) when interpolating
  // - Output fps is always the requested fps (achieved via interpolation if > native)
  const generationFps = shouldInterpolate ? NATIVE_FPS : requestedFps;
  const outputFps = requestedFps;

  console.log(`[DEBUG] About to set workflow parameters: width=${width}, height=${height}, frames=${frames}, seed=${seed}`);
  setParam(graph, template.descriptor, 'positivePrompt', pickPrompt(job));
  setParam(graph, template.descriptor, 'negativePrompt', pickNegative(job, defaults));
  setParam(graph, template.descriptor, 'width', width);
  setParam(graph, template.descriptor, 'height', height);

  // Verify parameters were set correctly
  const widthParam3 = template.descriptor.parameters?.width;
  const heightParam3 = template.descriptor.parameters?.height;
  const widthNodeId3 = Array.isArray(widthParam3) ? widthParam3[0]?.node : widthParam3?.node;
  const heightNodeId3 = Array.isArray(heightParam3) ? heightParam3[0]?.node : heightParam3?.node;
  if (widthNodeId3 && graph[widthNodeId3]) {
    console.log(`[DEBUG] Final workflow width node ${widthNodeId3}: ${JSON.stringify((graph[widthNodeId3] as any).inputs)}`);
  }
  if (heightNodeId3 && graph[heightNodeId3]) {
    console.log(`[DEBUG] Final workflow height node ${heightNodeId3}: ${JSON.stringify((graph[heightNodeId3] as any).inputs)}`);
  }
  setParam(graph, template.descriptor, 'frames', frames);
  setParam(graph, template.descriptor, 'seed', seed);
  setParam(graph, template.descriptor, 'shift', shift);
  // Set fps to generation fps (native rate) - CreateVideo fps updated after interpolation injection
  setParam(graph, template.descriptor, 'fps', generationFps);
  setParam(graph, template.descriptor, 'filenamePrefix', buildFilename(job, template.descriptor.id, width, height, frames, outputFps, seed));

  // Handle strength/denoisingStrength for img2img workflows
  // Accepts either 'strength' or 'denoisingStrength' from clientParams
  const strength = job.clientParams.strength ?? job.clientParams.denoisingStrength;
  if (strength !== undefined) {
    setParam(graph, template.descriptor, 'strength', strength);
    setParam(graph, template.descriptor, 'denoisingStrength', strength);
  }

  // Handle steps parameter with special logic for 2-pass workflows (i2v and t2v)
  // For 2-pass workflows, we need to:
  // 1. Set steps on both samplers
  // 2. Calculate start_at_step and end_at_step: first pass uses 0 to steps/2, second pass uses steps/2 to steps
  //
  // Default steps based on workflow type:
  // - lightx2v workflows (speed lora): 4 steps
  // - HQ workflows (non-lightx2v): 25 steps
  // - Image workflows may have their own defaults in manifest
  const isLightx2vWorkflow = job.workflowId.includes('_lightx2v') || job.workflowId.includes('_lightning');
  const isVideoWorkflow = job.workflowId.startsWith('wan_');
  const defaultSteps = isVideoWorkflow
    ? (isLightx2vWorkflow ? 4 : 25)
    : undefined; // Image workflows use manifest defaults

  // Get steps from job, manifest defaults, or computed defaults
  let steps = pickNumber(job, ['steps']) ?? (defaults.steps as number) ?? defaultSteps;

  // Apply min/max validation with workflow-appropriate limits
  if (steps !== undefined) {
    const stepsLimit = limits.steps || {
      min: isVideoWorkflow ? (isLightx2vWorkflow ? 4 : 20) : 2,
      max: isVideoWorkflow ? (isLightx2vWorkflow ? 8 : 40) : 60,
    };
    steps = clamp(steps, stepsLimit);

    const stepsRef = template.descriptor.parameters?.steps;
    if (stepsRef) {
      // Check if this is a 2-pass workflow (i2v or t2v)
      const isTwoPass = job.workflowId.includes('_i2v') || job.workflowId.includes('_t2v');

      if (isTwoPass && Array.isArray(stepsRef)) {
        // 2-pass workflow: set steps on both samplers and calculate step ranges
        const stepsPerPass = Math.floor(steps / 2);
        const firstPassEnd = stepsPerPass;
        const secondPassStart = stepsPerPass;

        // First pass (high noise): steps 0 to steps/2
        if (stepsRef[0]) {
          setNodeValue(graph, stepsRef[0], steps);
          const firstNode = graph[stepsRef[0].node] as Record<string, unknown> | undefined;
          if (firstNode && typeof firstNode === 'object' && 'inputs' in firstNode) {
            const inputs = firstNode.inputs as Record<string, unknown>;
            inputs.start_at_step = 0;
            inputs.end_at_step = firstPassEnd;
          }
        }

        // Second pass (low noise): steps steps/2 to steps
        if (stepsRef[1]) {
          setNodeValue(graph, stepsRef[1], steps);
          const secondNode = graph[stepsRef[1].node] as Record<string, unknown> | undefined;
          if (secondNode && typeof secondNode === 'object' && 'inputs' in secondNode) {
            const inputs = secondNode.inputs as Record<string, unknown>;
            inputs.start_at_step = secondPassStart;
            inputs.end_at_step = steps;
          }
        }
      } else {
        // Single-pass workflow or single sampler: just set steps
        setParam(graph, template.descriptor, 'steps', steps);
      }
    }
  }

  // Handle teacacheThreshold for Wan22 t2v and i2v workflows (full versions only)
  // TeaCache is dynamically injected ONLY when threshold > 0
  // This ensures workflows work even without TeaCache custom node installed
  //
  // Note: Lightning/LightX2V workflows use LoRA distillation and have a different
  // node structure (UNETLoader → LoRA → ModelSampling). TeaCache injection is
  // only supported for full workflows (UNETLoader → ModelSampling).
  const isT2V = job.workflowId.includes('_t2v');
  const isI2V = job.workflowId.includes('_i2v');
  const isLightning = job.workflowId.includes('_lightx2v') || job.workflowId.includes('_lightning');

  if ((isT2V || isI2V) && !isLightning) {
    // Determine threshold: clientParams takes precedence, then job.teaCache boolean
    let teacacheThreshold: number | undefined;
    if (job.clientParams.teacacheThreshold !== undefined) {
      teacacheThreshold = job.clientParams.teacacheThreshold as number;
    } else if (job.teaCache !== undefined) {
      teacacheThreshold = job.teaCache
        ? (isT2V ? 0.15 : 0.2)
        : 0.0;
    }

    // Only inject TeaCache nodes if threshold > 0
    if (teacacheThreshold !== undefined && teacacheThreshold > 0) {
      const modelType = isT2V ? 'wan2.1_t2v_14B_ret_mode' : 'wan2.1_i2v_720p_14B_ret_mode';
      const injectedCount = injectTeaCacheNodes(graph, teacacheThreshold, modelType);
      if (injectedCount === 0) {
        console.warn(`TeaCache injection requested (threshold=${teacacheThreshold}) but no eligible nodes found in workflow ${job.workflowId}`);
      }
    }
  }

  // Apply any additional parameters from manifest that are in clientParams
  // Note: lightning is handled at template selection time, not here
  const handledParams = new Set([
    'positivePrompt', 'negativePrompt', 'width', 'height', 'frames',
    'seed', 'shift', 'fps', 'filenamePrefix', 'prompt', 'text', 'lightning',
    'interpolation', // Handled separately
    'strength', 'denoisingStrength', // Handled above
    'steps', // Handled above
    'hasStartingImage', 'siImageBackgroundColor', // Asset metadata, not workflow params
    'teacacheThreshold', // Handled above (via clientParams or teaCache property)
  ]);
  for (const [key, ref] of Object.entries(template.descriptor.parameters ?? {})) {
    if (handledParams.has(key)) continue;
    const value = job.clientParams[key as keyof typeof job.clientParams];
    if (value !== undefined) {
      setParam(graph, template.descriptor, key, value);
    }
  }

  // Process assets and track which job keys are present
  const providedAssetKeys = new Set<string>();
  const defaultAssets = template.defaultAssets ?? {};

  Object.entries(template.descriptor.assets ?? {}).forEach(([assetKey, ref]) => {
    // Skip assets marked for dynamic injection - they'll be handled by injection code
    // This is used for Qwen multi-ref images where nodes are created at runtime
    if ((ref as unknown as Record<string, unknown>).dynamicInjection) {
      const lookupKeys = Array.isArray(ref.jobKey)
        ? ref.jobKey
        : ref.jobKey
          ? [ref.jobKey]
          : [assetKey];
      // Still track as provided for validation purposes
      lookupKeys.forEach((key) => {
        if (assets[key]) {
          providedAssetKeys.add(key);
        }
      });
      return; // Skip node value setting - injection code will handle it
    }

    const lookupKeys = Array.isArray(ref.jobKey)
      ? ref.jobKey
      : ref.jobKey
        ? [ref.jobKey]
        : [assetKey];

    const asset = lookupKeys
      .map((key) => assets[key])
      .find((entry) => Boolean(entry));

    if (asset) {
      // Track which job keys were provided
      lookupKeys.forEach((key) => {
        if (assets[key]) {
          providedAssetKeys.add(key);
        }
      });
      setNodeValue(graph, ref, asset.path);
    } else if (ref.defaultAsset && defaultAssets[ref.defaultAsset]) {
      // Use default asset from manifest when no asset is provided
      const defaultPath = defaultAssets[ref.defaultAsset];
      setNodeValue(graph, ref, defaultPath);
      // Track as provided so validation passes
      lookupKeys.forEach((key) => providedAssetKeys.add(key));
    } else if (ref.optional) {
      // Remove optional asset node and any references to it
      removeNodeAndReferences(graph, ref.node);
    } else {
      throw new Error(`Missing required asset '${assetKey}' for workflow ${template.descriptor.id}`);
    }
  });

  // Validate requireAtLeastOneOf constraint (skip if default assets were used)
  const validation = template.descriptor.validation;
  if (validation?.requireAtLeastOneOf && validation.requireAtLeastOneOf.length > 0) {
    const hasAtLeastOne = validation.requireAtLeastOneOf.some(
      (key) => providedAssetKeys.has(key)
    );
    if (!hasAtLeastOne) {
      throw new Error(
        `Workflow ${template.descriptor.id} requires at least one of: ${validation.requireAtLeastOneOf.join(', ')}`
      );
    }
  }

  // Inject additional context images for Qwen Image Edit workflows
  // This allows using a single base template instead of separate 1ref/2ref/3ref files
  if (isQwenImageEditWorkflowId(job.workflowId)) {
    // Check for context image 2 (either via flag or direct asset)
    if (assets.contextImage2) {
      const injected = injectQwenContextImage(graph, 2, assets.contextImage2.path);
      if (injected) {
        console.log(`Injected context image 2 for Qwen workflow ${job.workflowId}`);
      }
    }
    // Check for context image 3 (either via flag or direct asset)
    if (assets.contextImage3) {
      const injected = injectQwenContextImage(graph, 3, assets.contextImage3.path);
      if (injected) {
        console.log(`Injected context image 3 for Qwen workflow ${job.workflowId}`);
      }
    }
  }

  // Inject FILM/RIFE interpolation if needed (explicit or auto-enabled for high fps)
  if (shouldInterpolate) {
    injectFrameInterpolation(graph, interpolationMethod as 'film' | 'rife', outputFps);
  }

  // Ensure steps has a value for return (should always be set by this point)
  const finalSteps = steps ?? (isVideoWorkflow ? (isLightx2vWorkflow ? 4 : 25) : 20);

  return { prompt: graph, seed, frames, steps: finalSteps, outputFps, interpolated: shouldInterpolate };
}

function clone<T>(value: T): T {
  if (typeof structuredClone === 'function') {
    return structuredClone(value);
  }
  return JSON.parse(JSON.stringify(value));
}

/**
 * Remove a node from the graph and any references to it in other nodes.
 * This is used for optional assets that aren't provided.
 */
function removeNodeAndReferences(graph: Record<string, unknown>, nodeId: string) {
  // Delete the node itself
  delete graph[nodeId];

  // Find and remove any references to this node in other nodes
  for (const [, node] of Object.entries(graph)) {
    if (!node || typeof node !== 'object') continue;
    const nodeObj = node as Record<string, unknown>;
    const inputs = nodeObj.inputs as Record<string, unknown> | undefined;
    if (!inputs) continue;

    for (const [inputKey, inputValue] of Object.entries(inputs)) {
      // ComfyUI references are arrays like ["nodeId", slotIndex]
      if (Array.isArray(inputValue) && inputValue[0] === nodeId) {
        delete inputs[inputKey];
      }
    }
  }
}

function pickPrompt(job: SogniJobPayload) {
  return job.clientParams.positivePrompt ?? job.clientParams.prompt ?? job.clientParams.text ?? '';
}

function pickNegative(job: SogniJobPayload, defaults: Record<string, unknown>) {
  return job.clientParams.negativePrompt ?? defaults.negativePrompt ?? '';
}

function pickNumber(job: SogniJobPayload, keys: string[]) {
  for (const key of keys) {
    const value = job.clientParams[key as keyof typeof job.clientParams];
    if (typeof value === 'number') {
      return value;
    }
  }
  return undefined;
}

function setParam(
  graph: Record<string, unknown>,
  descriptor: WorkflowTemplateDescriptor,
  key: string,
  value: unknown,
) {
  if (value === undefined || value === null) {
    return;
  }
  const ref = descriptor.parameters?.[key] as NodeFieldRef | NodeFieldRef[] | undefined;
  if (!ref) {
    return;
  }
  if (Array.isArray(ref)) {
    ref.forEach((r) => setNodeValue(graph, r, value));
    return;
  }
  setNodeValue(graph, ref, value);
}

function setNodeValue(
  graph: Record<string, unknown>,
  ref: NodeFieldRef,
  value: unknown,
) {
  const node = graph[ref.node];
  if (!node || typeof node !== 'object') {
    throw new Error(`Node ${ref.node} missing in template`);
  }
  const segments = ref.path.split('.');
  let target: any = node;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const segment = segments[i];
    if (!(segment in target)) {
      if (ref.optional) {
        return;
      }
      target[segment] = {};
    }
    target = target[segment];
  }
  target[segments.at(-1)!] = value;
}

function clamp(value: number, bounds?: { min?: number; max?: number }) {
  if (!bounds) {
    return value;
  }
  if (typeof bounds.min === 'number' && value < bounds.min) {
    return bounds.min;
  }
  if (typeof bounds.max === 'number' && value > bounds.max) {
    return bounds.max;
  }
  return value;
}

function buildFilename(
  job: SogniJobPayload,
  workflowId: string,
  width: number,
  height: number,
  frames: number,
  fps: number,
  seed: number,
) {
  // Extract model type from workflow ID (e.g., "wan22-t2v-lightning" or "wan22-t2v-full")
  const modelName = workflowId.replace(/^wan_v2\.2-14b-fp8_?/, '').replace(/_/g, '-') || workflowId;
  return `video/${job.jobID}_${modelName}_seed${seed}_${width}x${height}_${frames}f_${fps}fps`;
}

/**
 * Inject frame interpolation (FILM or RIFE) into the workflow graph.
 *
 * This dynamically modifies the graph to:
 * 1. Find the CreateVideo node
 * 2. Find which node outputs images to CreateVideo
 * 3. Insert a VFI node between them (doubling frame count)
 * 4. Update CreateVideo fps to the new doubled rate
 *
 * The result is a single output video at 2x the original fps.
 */
function injectFrameInterpolation(
  graph: Record<string, unknown>,
  method: 'film' | 'rife',
  targetFps: number,
) {
  // Find the CreateVideo node
  const createVideoEntry = Object.entries(graph).find(([, node]) => {
    const n = node as Record<string, unknown>;
    return n.class_type === 'CreateVideo';
  });

  if (!createVideoEntry) {
    // No CreateVideo node found - workflow might use different video output
    // Try to find SaveVideo and work backwards
    console.warn('No CreateVideo node found, skipping interpolation injection');
    return;
  }

  const [createVideoId, createVideoNode] = createVideoEntry;
  const cvInputs = (createVideoNode as Record<string, unknown>).inputs as Record<string, unknown>;

  // Get the source node that provides images to CreateVideo
  const imagesInput = cvInputs.images;
  if (!Array.isArray(imagesInput) || imagesInput.length < 2) {
    console.warn('CreateVideo images input not found or invalid');
    return;
  }

  const [sourceNodeId, sourceSlot] = imagesInput as [string, number];

  // Generate a unique node ID for the VFI node
  // Find the highest existing node ID and add 1
  const existingIds = Object.keys(graph).map(id => parseInt(id, 10)).filter(n => !isNaN(n));
  const vfiNodeId = String(Math.max(...existingIds, 0) + 100); // Add 100 to avoid conflicts

  // Create the VFI node based on method
  const vfiNode = createVFINode(method, sourceNodeId, sourceSlot);
  graph[vfiNodeId] = vfiNode;

  // Rewire CreateVideo to use VFI output instead of original source
  cvInputs.images = [vfiNodeId, 0];

  // Update CreateVideo fps to the doubled rate
  cvInputs.fps = targetFps;
}

/**
 * Create a VFI (Video Frame Interpolation) node configuration.
 */
function createVFINode(
  method: 'film' | 'rife',
  sourceNodeId: string,
  sourceSlot: number,
): Record<string, unknown> {
  if (method === 'film') {
    return {
      inputs: {
        ckpt_name: 'film_net_fp32.pt',
        frames: [sourceNodeId, sourceSlot],
        clear_cache_after_n_frames: 10,
        multiplier: 2, // Double the frame count (16fps -> 32fps)
      },
      class_type: 'FILM VFI',
      _meta: {
        title: 'FILM Frame Interpolation (2x)',
      },
    };
  } else {
    // RIFE interpolation
    return {
      inputs: {
        ckpt_name: 'rife47.pth', // RIFE 4.7 - default and well-tested
        frames: [sourceNodeId, sourceSlot],
        clear_cache_after_n_frames: 10,
        multiplier: 2,
        fast_mode: true,
        ensemble: false, // ensemble=true is higher quality but 2x slower
        scale_factor: 1.0,
      },
      class_type: 'RIFE VFI',
      _meta: {
        title: 'RIFE Frame Interpolation (2x)',
      },
    };
  }
}

/**
 * Dynamically inject TeaCache nodes into a Wan 2-pass workflow.
 *
 * TeaCache is inserted between UNETLoader and ModelSamplingSD3 nodes.
 * This is only called when teacacheThreshold > 0, so workflows work
 * without TeaCache installed when the parameter is not passed or is 0.
 *
 * Structure before: UNETLoader -> ModelSamplingSD3
 * Structure after:  UNETLoader -> TeaCache -> ModelSamplingSD3
 *
 * @returns Number of TeaCache nodes injected (typically 2 for 2-pass workflows)
 */
function injectTeaCacheNodes(
  graph: Record<string, unknown>,
  threshold: number,
  modelType: string,
): number {
  // Find the highest existing node ID to generate unique IDs for new nodes
  const existingIds = Object.keys(graph).map(id => parseInt(id, 10)).filter(n => !isNaN(n));
  let nextNodeId = Math.max(...existingIds, 0) + 100;
  let injectedCount = 0;

  // Find ModelSamplingSD3 nodes that reference UNETLoader nodes
  // These are the connection points where we need to insert TeaCache
  for (const [, node] of Object.entries(graph)) {
    if (!node || typeof node !== 'object') continue;
    const nodeObj = node as Record<string, unknown>;

    if (nodeObj.class_type !== 'ModelSamplingSD3') continue;

    const inputs = nodeObj.inputs as Record<string, unknown> | undefined;
    if (!inputs) continue;

    // Check if model input is a reference to another node
    const modelInput = inputs.model;
    if (!Array.isArray(modelInput) || modelInput.length < 2) continue;

    const [sourceNodeId, sourceSlot] = modelInput as [string, number];
    const sourceNode = graph[sourceNodeId] as Record<string, unknown> | undefined;
    if (!sourceNode) continue;

    // Only inject TeaCache if the source is a UNETLoader (not LoRA or other)
    // This ensures we don't inject into lightning workflows which have:
    // UNETLoader -> LoraLoaderModelOnly -> ModelSamplingSD3
    if (sourceNode.class_type !== 'UNETLoader') continue;

    // Create a new TeaCache node
    const teaCacheNodeId = String(nextNodeId++);
    graph[teaCacheNodeId] = {
      inputs: {
        model: [sourceNodeId, sourceSlot],
        model_type: modelType,
        rel_l1_thresh: threshold,
        start_percent: 0.2,
        end_percent: 0.9,
        cache_device: 'cuda',
      },
      class_type: 'TeaCache',
      _meta: {
        title: `TeaCache (threshold=${threshold})`,
      },
    };

    // Rewire ModelSamplingSD3 to use TeaCache output instead of UNETLoader
    inputs.model = [teaCacheNodeId, 0];
    injectedCount++;
  }

  return injectedCount;
}

/**
 * Inject additional context images into Qwen Image Edit workflows.
 * 
 * Qwen's TextEncodeQwenImageEditPlus node supports optional image2 and image3 inputs.
 * This function dynamically adds the LoadImage and FluxKontextImageScale nodes
 * when additional context images are provided, wiring them to the TextEncode nodes.
 * 
 * This allows us to use a single base template instead of separate 1ref/2ref/3ref files.
 * 
 * Node structure added for each image:
 * - LoadImage (79 for image2, 80 for image3)
 * - FluxKontextImageScale (391 for image2, 392 for image3)
 * - Wire to TextEncode nodes 110 and 111
 * 
 * @param graph - The workflow graph to modify
 * @param imageNum - Which image to inject (2 or 3)
 * @param imagePath - Path to the image file
 * @returns true if injection was successful
 */
export function injectQwenContextImage(
  graph: Record<string, unknown>,
  imageNum: 2 | 3,
  imagePath: string,
): boolean {
  // Node IDs following the existing convention from hardcoded templates
  const loadImageId = imageNum === 2 ? '79' : '80';
  const scaleId = imageNum === 2 ? '391' : '392';
  const inputKey = `image${imageNum}`;

  // Find the TextEncode nodes (110 = negative, 111 = positive)
  const textEncode110 = graph['110'] as Record<string, unknown> | undefined;
  const textEncode111 = graph['111'] as Record<string, unknown> | undefined;

  if (!textEncode110 || !textEncode111) {
    console.warn(`Cannot inject context image ${imageNum}: TextEncode nodes 110/111 not found`);
    return false;
  }

  // Verify these are TextEncodeQwenImageEditPlus nodes
  if (textEncode110.class_type !== 'TextEncodeQwenImageEditPlus' ||
      textEncode111.class_type !== 'TextEncodeQwenImageEditPlus') {
    console.warn(`Cannot inject context image ${imageNum}: nodes 110/111 are not TextEncodeQwenImageEditPlus`);
    return false;
  }

  // Inject LoadImage node
  graph[loadImageId] = {
    _meta: { title: `Load Context Image ${imageNum}` },
    class_type: 'LoadImage',
    inputs: {
      image: imagePath,
    },
  };

  // Inject FluxKontextImageScale node (scales image for Qwen processing)
  graph[scaleId] = {
    class_type: 'FluxKontextImageScale',
    inputs: {
      image: [loadImageId, 0],
    },
  };

  // Wire the scaled image to both TextEncode nodes
  const inputs110 = textEncode110.inputs as Record<string, unknown>;
  const inputs111 = textEncode111.inputs as Record<string, unknown>;

  inputs110[inputKey] = [scaleId, 0];
  inputs111[inputKey] = [scaleId, 0];

  return true;
}

/**
 * Check if a workflow is a Qwen Image Edit workflow that supports dynamic context images.
 */
function isQwenImageEditWorkflowId(workflowId: string): boolean {
  return workflowId.startsWith('qwen_image_edit_');
}
