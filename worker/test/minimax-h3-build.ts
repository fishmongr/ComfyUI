import { WorkflowTemplateManager } from '../src/workflows/templateManager.js';
import { buildWorkflowPrompt } from '../src/workflows/builder.js';
import type { AssetMap } from '../src/workflows/builder.js';
import type { SogniJobPayload, WorkflowId } from '../src/types.js';

const MANIFEST = '../workflows/minimax-h3/manifest.json';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`ASSERT FAILED: ${message}`);
}

function job(workflowId: WorkflowId, frames = 124): SogniJobPayload {
  return {
    jobID: `test-${workflowId}`,
    workflowId,
    clientParams: {
      positivePrompt: 'A cinematic forest glide with native birdsong and soft wind.',
      width: 1344,
      height: 768,
      frames,
      fps: 24,
      seed: 42,
      steps: 20,
      sampler: 'res_multistep',
      scheduler: 'simple',
      generateAudio: true,
    },
  };
}

async function build(
  manager: WorkflowTemplateManager,
  workflowId: WorkflowId,
  assets: AssetMap = {},
) {
  const template = await manager.getTemplate(workflowId);
  return buildWorkflowPrompt(job(workflowId, 125), template, assets).prompt;
}

async function main() {
  const manager = await WorkflowTemplateManager.create(MANIFEST);
  const ids = manager.listWorkflowIds();
  assert(ids.length === 3, 'all three MiniMax H3 FL2VA workflows are registered');

  const t2v = await build(manager, 'minimax-h3-fl2va-fp8_t2v');
  assert((t2v['20'].inputs as any).length === 141, 'frames snap upward to the 17k+5 grid');
  assert((t2v['20'].inputs as any).width === 1344, 'native landscape width retained');
  assert((t2v['50'].inputs as any).fps === 24, 'native 24fps is retained without interpolation');
  assert((t2v['30'].inputs as any).steps === 20, 'official 20-step schedule is retained');
  assert((t2v['31'].inputs as any).sampler_name === 'res_multistep', 'official sampler is retained');
  assert(!Object.values(t2v).some((node: any) => node.class_type === 'FILM VFI'), 'no frame interpolation is injected');
  assert((t2v['50'].inputs as any).audio[0] === '41', 'stereo audio is muxed into the video');

  const oversizedJob = job('minimax-h3-fl2va-fp8_t2v');
  oversizedJob.clientParams.height = 1344;
  const t2vTemplate = await manager.getTemplate('minimax-h3-fl2va-fp8_t2v');
  let oversizedRejected = false;
  try {
    buildWorkflowPrompt(oversizedJob, t2vTemplate, {});
  } catch (error) {
    oversizedRejected = error instanceof Error && error.message.includes('exceeds the 1032192-pixel workflow limit');
  }
  assert(oversizedRejected, 'oversized H3 canvases fail hard inside the worker');

  const i2v = await build(
    manager,
    'minimax-h3-fl2va-fp8_i2v',
    { referenceImage: { path: 'first.png' } },
  );
  assert((i2v['5'].inputs as any).image === 'first.png', 'first frame is injected');
  assert((i2v['20'].inputs as any).first_frame[0] === '5', 'first frame conditions H3');

  const flf2v = await build(
    manager,
    'minimax-h3-fl2va-fp8_flf2v',
    {
      referenceImage: { path: 'first.png' },
      referenceImageEnd: { path: 'last.png' },
    },
  );
  assert((flf2v['5'].inputs as any).image === 'first.png', 'first frame is injected for FLF2V');
  assert((flf2v['6'].inputs as any).image === 'last.png', 'last frame is injected for FLF2V');
  assert((flf2v['20'].inputs as any).last_frame[0] === '6', 'last frame conditions H3');

  console.log('MiniMax H3 workflow build tests passed.');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
