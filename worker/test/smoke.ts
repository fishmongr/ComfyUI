/**
 * Smoke test for Wan 2.2 worker components.
 * Validates template loading, workflow building, and ComfyUI session logic
 * without requiring live Sogni or ComfyUI connections.
 */

import { WorkflowTemplateManager } from '../src/workflows/templateManager.js';
import { buildWorkflowPrompt } from '../src/workflows/builder.js';
import type { SogniJobPayload } from '../src/types.js';

async function runTests() {
  console.log('=== Wan 2.2 Worker Smoke Tests ===\n');

  // Test 1: Load templates
  console.log('Test 1: Loading workflow templates...');
  const manifestPath = '../workflows/wan2.2/manifest.json';
  const manager = await WorkflowTemplateManager.create(manifestPath);

  const workflowIds = manager.listWorkflowIds();
  console.log(`  Loaded ${workflowIds.length} workflow types: ${workflowIds.join(', ')}`);

  if (workflowIds.length < 10) {
    throw new Error(`Expected at least 10 workflow types (5 lightning + 5 full), got ${workflowIds.length}`);
  }
  console.log('  ✓ Templates loaded\n');

  // Test 2: Get T2V template (lightning version)
  console.log('Test 2: Retrieving T2V template (lightning)...');
  const t2vTemplate = await manager.getTemplate('wan_v2.2-14b-fp8-lightning_text-to-video');
  if (!t2vTemplate) {
    throw new Error('T2V lightning template not found');
  }
  console.log(`  Template ID: ${t2vTemplate.descriptor.id}`);
  console.log(`  Workflow ID: ${t2vTemplate.descriptor.workflowId}`);
  console.log(`  Path: ${t2vTemplate.path}`);
  console.log('  ✓ T2V template retrieved\n');

  // Test 3: Build workflow from job payload
  console.log('Test 3: Building workflow from job payload...');
  const mockJob: SogniJobPayload = {
    jobID: 'test-job-123',
    workflowId: 'wan_v2.2-14b-fp8-lightning_text-to-video',
    clientParams: {
      positivePrompt: 'A beautiful sunset over mountains',
      negativePrompt: 'blurry, low quality',
      width: 832,
      height: 1216,
      frames: 81,
      seed: 12345,
      fps: 16
    }
  };

  const result = buildWorkflowPrompt(mockJob, t2vTemplate, {});
  const workflow = result.prompt;

  // Verify prompt was patched
  const positiveNode = workflow['89'] as { inputs?: { text?: string } };
  if (!positiveNode || positiveNode.inputs?.text !== mockJob.clientParams.positivePrompt) {
    throw new Error('Positive prompt not patched correctly');
  }

  const latentNode = workflow['74'] as { inputs?: { width?: number; height?: number; length?: number } };
  if (!latentNode || latentNode.inputs?.width !== 832) {
    throw new Error('Width not patched correctly');
  }

  console.log('  Patched nodes verified:');
  console.log(`    - Positive prompt: "${positiveNode.inputs!.text!.slice(0, 40)}..."`);
  console.log(`    - Dimensions: ${latentNode.inputs!.width}x${latentNode.inputs!.height}`);
  console.log(`    - Frames: ${latentNode.inputs!.length}`);
  console.log('  ✓ Workflow built successfully\n');

  // Test 4: S2V template with assets
  console.log('Test 4: Retrieving S2V template with asset mappings...');
  const s2vTemplate = await manager.getTemplate('wan_v2.2-14b-fp8-lightning_sound-to-video');
  if (!s2vTemplate) {
    throw new Error('S2V template not found');
  }

  const assets = s2vTemplate.descriptor.assets;
  if (!assets || !assets.audio) {
    throw new Error('S2V template missing audio asset mapping');
  }
  console.log(`  Audio asset node: ${assets.audio.node}, path: ${assets.audio.path}`);
  console.log('  ✓ S2V template with assets retrieved\n');

  // Test 5: I2V template with start_image and optional end_image assets
  console.log('Test 5: Retrieving I2V template with asset mappings...');
  const i2vTemplate = await manager.getTemplate('wan_v2.2-14b-fp8-lightning_image-to-video');
  if (!i2vTemplate) {
    throw new Error('I2V template not found');
  }

  const i2vAssets = i2vTemplate.descriptor.assets;
  if (!i2vAssets || !i2vAssets.start_image) {
    throw new Error('I2V template missing start_image asset mapping');
  }
  if (!i2vAssets.end_image) {
    throw new Error('I2V template missing end_image asset mapping');
  }
  console.log(`  Start image asset node: ${i2vAssets.start_image.node}`);
  console.log(`  End image asset node: ${i2vAssets.end_image.node} (optional: ${i2vAssets.end_image.optional})`);
  console.log('  ✓ I2V template with assets retrieved (supports first+last frame)\n');

  // Test 6: Animate templates
  console.log('Test 6: Verifying animate templates...');
  const animateMoveTemplate = await manager.getTemplate('wan_v2.2-14b-fp8-lightning_animate-move');
  const animateReplaceTemplate = await manager.getTemplate('wan_v2.2-14b-fp8-lightning_animate-replace');

  if (!animateMoveTemplate || !animateReplaceTemplate) {
    throw new Error('Animate templates not found');
  }

  if (!animateMoveTemplate.descriptor.assets?.character_image || !animateMoveTemplate.descriptor.assets?.driving_video) {
    throw new Error('Animate-move missing required asset mappings');
  }

  console.log('  ✓ Animate-move template verified');
  console.log('  ✓ Animate-replace template verified\n');

  // Test 7: hasWorkflow method
  console.log('Test 7: Testing hasWorkflow method...');
  if (!manager.hasWorkflow('wan_v2.2-14b-fp8-lightning_text-to-video')) {
    throw new Error('hasWorkflow returned false for t2v lightning');
  }
  if (!manager.hasWorkflow('wan_v2.2-14b-fp8_text-to-video')) {
    throw new Error('hasWorkflow returned false for t2v full');
  }
  if (manager.hasWorkflow('wan_v2.2-14b-fp8_nonexistent' as any)) {
    throw new Error('hasWorkflow returned true for nonexistent workflow');
  }
  console.log('  ✓ hasWorkflow method works correctly\n');

  console.log('=== All Tests Passed ===');
}

runTests().catch((err) => {
  console.error('Test failed:', err.message);
  process.exit(1);
});
