/**
 * Quick smoke test - validates all workflows can load and build
 */
import { WorkflowTemplateManager } from '../src/workflows/templateManager.js';
import { buildWorkflowPrompt } from '../src/workflows/builder.js';
import type { SogniJobPayload } from '../src/types.js';

async function testAll() {
  const manager = await WorkflowTemplateManager.create('../workflows/wan2.2/manifest.json');
  const workflows = manager.listWorkflowIds();

  console.log(`Testing all ${workflows.length} workflows...\n`);

  let passed = 0;
  let failed = 0;

  for (const wfId of workflows) {
    try {
      const template = await manager.getTemplate(wfId);
      const job: SogniJobPayload = {
        jobID: 'test',
        workflowId: wfId,
        clientParams: {
          positivePrompt: 'test prompt',
          negativePrompt: 'bad quality',
          width: 640,
          height: 640,
          frames: 1,  // Single frame for fast smoke test
          seed: 12345,
          fps: 16
        }
      };
      const result = buildWorkflowPrompt(job, template!, {});
      const nodeCount = Object.keys(result.prompt).length;
      console.log(`✓ ${wfId} (${nodeCount} nodes)`);
      passed++;
    } catch (e: any) {
      console.log(`✗ ${wfId} - ${e.message}`);
      failed++;
    }
  }

  console.log(`\n=== Results: ${passed} passed, ${failed} failed ===`);
  if (failed > 0) process.exit(1);
}

testAll();



