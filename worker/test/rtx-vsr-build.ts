/**
 * Offline build test for the NVIDIA RTX VSR upscaler template.
 *
 * The interesting case here is that RTXVideoSuperResolution is a ComfyUI
 * DynamicCombo node: its nested option fields are serialized with a dot INSIDE
 * the key ("resize_type.width"), sitting next to a sibling string key
 * ("resize_type"). A naive dot-path walk descends into that string instead of
 * assigning, so these assertions are what keep width/height actually reaching
 * the graph rather than silently no-oping back to the template defaults.
 *
 * Also covers the shape of a prompt-less workflow: no positivePrompt, seed,
 * steps, sampler or scheduler is declared, and the required startingImage asset
 * must be enforced rather than quietly dropped.
 */
import { WorkflowTemplateManager } from '../src/workflows/templateManager.js';
import { buildWorkflowPrompt } from '../src/workflows/builder.js';
import { isImageWorkflow, isUpscaleWorkflow, isVideoWorkflow } from '../src/types.js';
import type { SogniJobPayload } from '../src/types.js';

const WF_ID = 'rtx_vsr_pro' as const;
const VSR_NODE = '50';
const LOAD_NODE = '41';
const SAVE_NODE = '9';

let failures = 0;

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) {
    failures += 1;
    console.error(`  FAIL  ${msg}`);
    return;
  }
  console.log(`  ok    ${msg}`);
}

function baseJob(width: number, height: number): SogniJobPayload {
  return {
    jobID: 'test-rtx-vsr',
    workflowId: WF_ID,
    clientParams: { width, height },
  } as SogniJobPayload;
}

const ASSETS = {
  startingImage: { path: '/tmp/fake-source.png', width: 1024, height: 1024 },
} as any;

async function main() {
  const manager = await WorkflowTemplateManager.create('../workflows/image/manifest.json');

  console.log('\n[classification]');
  assert(isImageWorkflow(WF_ID), 'classified as an image workflow');
  assert(isUpscaleWorkflow(WF_ID), 'classified as an upscale workflow');
  assert(!isVideoWorkflow(WF_ID), 'not classified as a video workflow');

  console.log('\n[template resolution]');
  const tpl = await manager.getTemplate(WF_ID);
  assert(tpl, 'template resolves without an explicit variant');

  console.log('\n[graph shape]');
  const { prompt } = buildWorkflowPrompt(baseJob(2048, 2048), tpl!, ASSETS);
  assert(prompt[VSR_NODE]?.class_type === 'RTXVideoSuperResolution', `node ${VSR_NODE} is RTXVideoSuperResolution`);
  assert(prompt[LOAD_NODE]?.class_type === 'LoadImage', `node ${LOAD_NODE} is LoadImage`);
  assert(prompt[SAVE_NODE]?.class_type === 'SaveImage', `node ${SAVE_NODE} is SaveImage`);

  const vsr = prompt[VSR_NODE].inputs as any;
  assert(Array.isArray(vsr.images) && vsr.images[0] === LOAD_NODE, 'VSR consumes the LoadImage output');
  assert((prompt[SAVE_NODE].inputs as any).images[0] === VSR_NODE, 'SaveImage consumes the VSR output');

  console.log('\n[dotted DynamicCombo keys]');
  assert(vsr.resize_type === 'target dimensions', 'resize_type option preserved as a sibling string');
  assert(vsr['resize_type.width'] === 2048, `resize_type.width injected (got ${vsr['resize_type.width']})`);
  assert(vsr['resize_type.height'] === 2048, `resize_type.height injected (got ${vsr['resize_type.height']})`);
  assert(vsr['resize_type.keep_aspect_ratio'] === true, 'keep_aspect_ratio stays on so sources are never stretched');
  assert(vsr.quality === 'ULTRA', 'quality stays ULTRA');
  // The failure mode this guards: descending into the sibling string would
  // leave the template default in place instead of the requested size.
  assert(
    typeof vsr.resize_type === 'string' && !(vsr.resize_type as any).width,
    'resize_type was not turned into an object',
  );

  console.log('\n[dimension plumbing]');
  const wide = buildWorkflowPrompt(baseJob(7680, 4320), tpl!, ASSETS).prompt[VSR_NODE].inputs as any;
  assert(wide['resize_type.width'] === 7680, `8K width passes through (got ${wide['resize_type.width']})`);
  assert(wide['resize_type.height'] === 4320, `8K height passes through (got ${wide['resize_type.height']})`);

  const maxEdge = buildWorkflowPrompt(baseJob(15360, 15360), tpl!, ASSETS).prompt[VSR_NODE].inputs as any;
  assert(maxEdge['resize_type.width'] === 15360, `16K UHD max width passes through (got ${maxEdge['resize_type.width']})`);
  assert(maxEdge['resize_type.height'] === 15360, `16K UHD max height passes through (got ${maxEdge['resize_type.height']})`);

  const clamped = buildWorkflowPrompt(baseJob(99999, 99999), tpl!, ASSETS).prompt[VSR_NODE].inputs as any;
  assert(clamped['resize_type.width'] === 15360, `oversize width clamps to 15360 (got ${clamped['resize_type.width']})`);
  assert(clamped['resize_type.height'] === 15360, `oversize height clamps to 15360 (got ${clamped['resize_type.height']})`);

  console.log('\n[asset wiring]');
  assert(
    (prompt[LOAD_NODE].inputs as any).image === '/tmp/fake-source.png',
    'startingImage path injected into LoadImage',
  );

  // Socket test jobs carry no user image (the test keyFrame template leaves
  // hasStartingImage unset), so the manifest placeholder has to stand in or
  // every test job for this model would fail and flag the worker. Real jobs are
  // prevented from reaching here imageless by the socket-side guard in
  // jobsController (upscale models reject a request with no starting image
  // before the artist is charged).
  const fallback = buildWorkflowPrompt(baseJob(2048, 2048), tpl!, {} as any).prompt;
  const fallbackImage = (fallback[LOAD_NODE].inputs as any).image;
  assert(
    typeof fallbackImage === 'string' && fallbackImage.includes('placeholder'),
    `test jobs fall back to the manifest placeholder (got ${fallbackImage})`,
  );

  console.log('\n[prompt-less shape]');
  const params = tpl!.descriptor.parameters ?? {};
  for (const absent of ['positivePrompt', 'negativePrompt', 'seed', 'steps', 'sampler', 'scheduler', 'cfg']) {
    assert(!(absent in params), `no ${absent} parameter declared`);
  }

  console.log(failures === 0 ? '\nPASS\n' : `\n${failures} FAILURE(S)\n`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
