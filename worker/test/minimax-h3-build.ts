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

  // H3 is prompted in natural language: cinematic prose, a timed shot list with bracketed
  // timecodes, inline audio direction and exclusions as plain sentences. The bracketed
  // timecodes, the straight quotes around dialogue and the blank lines between beats all
  // have to reach the node untouched, so this is the shape most artists will submit.
  const naturalPrompt = [
    'A rooftop observatory at dusk, shot on 35mm with a wide anamorphic lens.',
    '',
    '[0-2 seconds] Slow push in on an astronomer as she leans into the eyepiece of a brass telescope.',
    '',
    '[2-4 seconds] She pulls back, turns toward camera, and says: "It\'s moving. That\'s not a satellite."',
    '',
    'Audio: low city hum, the dry click of the focus knob, her voice close and unamplified.',
    'Music: one sustained cello note enters at 2 seconds. No percussion.',
    '',
    'Keep the frame free of on-screen text and lens flares.',
  ].join('\n');
  const naturalJob = job('minimax-h3-fl2va-fp8_t2v');
  naturalJob.clientParams.positivePrompt = naturalPrompt;
  const naturalGraph = buildWorkflowPrompt(
    naturalJob,
    await manager.getTemplate('minimax-h3-fl2va-fp8_t2v'),
    {},
  ).prompt;
  assert(
    (naturalGraph['20'].inputs as any).prompt === naturalPrompt,
    'natural-language timed shot list reaches the node verbatim (timecodes, quotes, blank lines)',
  );

  // Every workflow default prompt is a copy-ready natural-language template, so none of them
  // may drift back to the IR field names or the tagged dialogue form.
  for (const workflowId of [
    'minimax-h3-fl2va-fp8_t2v',
    'minimax-h3-fl2va-fp8_i2v',
    'minimax-h3-fl2va-fp8_flf2v',
  ] as const) {
    const template = await manager.getTemplate(workflowId);
    const defaultPrompt = String((template.graph['20'] as any).inputs.prompt);
    assert(defaultPrompt.includes('[0-2 seconds]'), `${workflowId} default prompt uses a timed shot list`);
    assert(/\nAudio: /.test(defaultPrompt), `${workflowId} default prompt directs the audio explicitly`);
    assert(!defaultPrompt.includes('integrated_multimodal_description'), `${workflowId} default prompt is natural language, not IR`);
    assert(!defaultPrompt.includes('<d>'), `${workflowId} default prompt has no tagged dialogue`);
  }

  // MiniMax's tagged markup is OPTIONAL for artists, but when they do write it, it must survive
  // the builder byte-for-byte. Angle-bracket tags (<d>, </d>, <Picture 1>, <scenetrans>,
  // <cutoff>), speaker spans (S1,S2), the U+2014 alignment em dash, straight quotes and the
  // blank lines between the three IR fields are all load-bearing, so any escaping or
  // quote/whitespace normalisation is a defect.
  const irPrompt = [
    'How the reference pictures align with the target video — Picture 1 (from Shot 1) aligns with the 0.00-second mark of the target video; Picture 2 (from Shot 1) aligns with the 5.17-second mark of the target video.',
    '',
    'integrated_multimodal_description: [Shot 1] Live-action, cinematic, the woman from <Picture 1> lifts a sign reading "OPEN". The two children (S1,S2) shout together, <d>[English] Wait for us!</d> <scenetrans> Her reply is still running when the clip ends <cutoff>',
    '',
    'overall_soundscape: Rain on pavement and footsteps.',
    '',
    'non_diegetic_music: N/A',
  ].join('\n');
  const irJob = job('minimax-h3-fl2va-fp8_flf2v');
  irJob.clientParams.positivePrompt = irPrompt;
  const irGraph = buildWorkflowPrompt(
    irJob,
    await manager.getTemplate('minimax-h3-fl2va-fp8_flf2v'),
    { referenceImage: { path: 'first.png' }, referenceImageEnd: { path: 'last.png' } },
  ).prompt;
  assert(
    (irGraph['20'].inputs as any).prompt === irPrompt,
    'H3-Context-IR markup reaches the node verbatim (no escaping or quote normalisation)',
  );

  console.log('MiniMax H3 workflow build tests passed.');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
