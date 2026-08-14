/**
 * Emits the built rtx_vsr_pro prompt as JSON so it can be POSTed to a live
 * ComfyUI. Used to verify the builder's output is accepted by the real node,
 * not just that it matches expectations in-process.
 *
 * Usage: tsx test/rtx-vsr-emit.ts <width> <height> <sourceImagePath>
 */
import { WorkflowTemplateManager } from '../src/workflows/templateManager.js';
import { buildWorkflowPrompt } from '../src/workflows/builder.js';
import type { SogniJobPayload } from '../src/types.js';

const width = Number(process.argv[2] || 2048);
const height = Number(process.argv[3] || 2048);
const source = process.argv[4] || 'probe_src.png';

const manager = await WorkflowTemplateManager.create('../workflows/image/manifest.json');
const tpl = await manager.getTemplate('rtx_vsr_pro');
const job = {
  jobID: 'emit',
  workflowId: 'rtx_vsr_pro',
  clientParams: { width, height },
} as SogniJobPayload;

const { prompt } = buildWorkflowPrompt(job, tpl!, {
  startingImage: { path: source, width: 1024, height: 1024 },
} as any);

process.stdout.write(JSON.stringify(prompt));
