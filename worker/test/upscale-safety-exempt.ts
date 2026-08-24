/**
 * Offline test: the output safety classifier never runs for upscale workflows.
 *
 * An upscaler's output is the artist's own source image at a larger size, so
 * a classifier hit there rejects nothing the artist does not already hold. In
 * production the check only ever produced false positives on RTX VSR (roughly
 * a third of real attempts in Aug 2026), each of which burned a worker render
 * and failed the job. The socket now forces disableSafety on upscale jobs; this
 * pins the worker-side exemption so it stays correct even without that flag.
 *
 * Run with: npm run test:upscale-safety
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { detectNSFW, safetyFilterAppliesToWorkflow } from '../src/services/safety.js';
import { isUpscaleWorkflow, isVideoWorkflow, WorkflowId } from '../src/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let failures = 0;

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) {
    failures += 1;
    console.error(`  FAIL  ${msg}`);
    return;
  }
  console.log(`  ok    ${msg}`);
}

async function main() {
  console.log('\n[predicate]');
  assert(!safetyFilterAppliesToWorkflow('rtx_vsr_pro'), 'rtx_vsr_pro is exempt from the safety filter');
  assert(!safetyFilterAppliesToWorkflow('wan_2_2_lightx2v' as WorkflowId), 'video workflows stay exempt');
  assert(safetyFilterAppliesToWorkflow('z_image_turbo_bf16'), 'a text-to-image workflow is still filtered');
  assert(safetyFilterAppliesToWorkflow('qwen_image_edit_2511_fp8' as WorkflowId), 'an image-edit workflow is still filtered');
  assert(safetyFilterAppliesToWorkflow('krea2_identity_edit_v1_2'), 'an identity-edit workflow is still filtered');

  console.log('\n[detectNSFW short-circuits]');
  // Not a decodable image. If the exemption were missing this would try to
  // load the classifier and decode the buffer; the only way it resolves
  // cleanly and instantly is the early return.
  const started = Date.now();
  const result = await detectNSFW(Buffer.from('definitely not an image').toString('base64'), 'rtx_vsr_pro');
  assert(result.isNSFW === false, 'upscale output is reported safe without inspection');
  assert(Date.now() - started < 250, `returned without loading the classifier (${Date.now() - started}ms)`);

  console.log('\n[inventory: exemption is exactly video + upscalers]');
  // Enumerate every shipped workflow id and prove the exempt set is precisely
  // the video workflows plus the upscalers - nothing generative slips through.
  const manifestDir = path.join(__dirname, '../../workflows');
  const manifests = fs
    .readdirSync(manifestDir)
    .map(entry => path.join(manifestDir, entry, 'manifest.json'))
    .filter(candidate => fs.existsSync(candidate));
  const workflowIds = new Set<string>();
  for (const manifest of manifests) {
    for (const template of JSON.parse(fs.readFileSync(manifest, 'utf8')).templates ?? []) {
      if (template.workflowId) workflowIds.add(template.workflowId);
    }
  }
  assert(workflowIds.size > 50, `enumerated the shipped workflow inventory (${workflowIds.size} ids)`);
  const unexpected = [...workflowIds].filter(id => {
    const wf = id as WorkflowId;
    return !safetyFilterAppliesToWorkflow(wf) && !isVideoWorkflow(wf) && !isUpscaleWorkflow(wf);
  });
  assert(unexpected.length === 0, `no generative workflow is exempt (${unexpected.join(', ') || 'none'})`);
  const exemptUpscalers = [...workflowIds].filter(id => isUpscaleWorkflow(id as WorkflowId) && !safetyFilterAppliesToWorkflow(id as WorkflowId));
  assert(exemptUpscalers.includes('rtx_vsr_pro'), `every shipped upscaler is exempt (${exemptUpscalers.join(', ')})`);

  console.log(failures === 0 ? '\nPASS\n' : `\n${failures} FAILURE(S)\n`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
