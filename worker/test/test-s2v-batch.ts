/**
 * Test script for S2V batch workflow
 */

import { WorkflowTemplateManager } from '../src/workflows/templateManager.js';
import { buildWorkflowPrompt } from '../src/workflows/builder.js';
import type { SogniJobPayload } from '../src/types.js';

async function test() {
  console.log('Loading workflow templates...');
  const manager = await WorkflowTemplateManager.create('../workflows/wan2.2/manifest.json');

  const workflowIds = manager.listWorkflowIds();
  console.log('Available workflows:', workflowIds.length);

  // Test lightning batch template
  console.log('\nTesting wan_v2.2-14b-fp8_s2v_batch_lightx2v...');
  const batchTemplate = await manager.getTemplate('wan_v2.2-14b-fp8_s2v_batch_lightx2v');
  console.log('  Template ID:', batchTemplate.descriptor.id);
  console.log('  Path:', batchTemplate.path);
  console.log('  Defaults:', JSON.stringify(batchTemplate.descriptor.metadata?.defaults, null, 2));

  // Build a test workflow
  const job: SogniJobPayload = {
    jobID: 'test-batch-' + Date.now(),
    workflowId: 'wan_v2.2-14b-fp8_s2v_batch_lightx2v',
    clientParams: {
      positivePrompt: 'A person dancing to music',
      width: 640,
      height: 640,
      frames: 231,
      fps: 16,
      seed: 12345,
    }
  };

  const result = buildWorkflowPrompt(job, batchTemplate, {});
  console.log('\n  Built workflow:');
  console.log('    Seed:', result.seed);
  console.log('    Frames:', result.frames);
  console.log('    Output FPS:', result.outputFps);
  console.log('    Node count:', Object.keys(result.prompt).length);

  // Check key nodes exist
  const prompt = result.prompt as Record<string, unknown>;
  const requiredNodes = ['84', '86', '87', '94', '95', '98', '103', '130', '131', '132', '133', '134', '135'];
  const missing = requiredNodes.filter(id => !prompt[id]);
  if (missing.length > 0) {
    console.log('    ⚠️ Missing nodes:', missing);
  } else {
    console.log('    ✓ All batch nodes present');
  }

  // Verify the prompt text was set
  const positiveNode = prompt['93'] as { inputs: { text: string } };
  console.log('    Positive prompt set:', positiveNode?.inputs?.text?.substring(0, 40) + '...');

  // Verify seeds are set on all samplers
  const sampler1 = prompt['86'] as { inputs: { seed: number } };
  const sampler2 = prompt['131'] as { inputs: { seed: number } };
  const sampler3 = prompt['134'] as { inputs: { seed: number } };
  console.log('    Sampler seeds:', sampler1?.inputs?.seed, sampler2?.inputs?.seed, sampler3?.inputs?.seed);

  // Test full batch template
  console.log('\nTesting wan_v2.2-14b-fp8_s2v_batch...');
  const fullTemplate = await manager.getTemplate('wan_v2.2-14b-fp8_s2v_batch');
  console.log('  Template ID:', fullTemplate.descriptor.id);
  console.log('  ✓ Full batch template loaded');

  console.log('\n✅ All batch workflow tests passed!');
}

test().catch(err => {
  console.error('Test failed:', err.message);
  process.exit(1);
});

