/**
 * Test the WorkflowConfigLoader against the Sogni API.
 */

import { WorkflowConfigLoader } from '../src/workflows/configLoader.js';
import { loadConfig } from '../src/config.js';

async function runTest() {
  console.log('=== Workflow Config Loader Test ===\n');

  // Use staging environment for testing
  process.env.SOGNI_ENV = process.env.SOGNI_ENV || 'staging';
  process.env.API_KEY = process.env.API_KEY || 'test-key';
  process.env.NFT_TOKEN_ID = process.env.NFT_TOKEN_ID || 'test-token';

  const config = loadConfig();
  console.log(`Environment: ${config.sogniEnv}`);
  console.log(`API URL: ${config.sogniHosts.api}\n`);

  const loader = new WorkflowConfigLoader(config);

  try {
    // Test 1: Load configuration from API
    console.log('Test 1: Loading configuration from Sogni API...');
    const wanConfig = await loader.loadConfiguration();
    console.log(`  Last updated: ${wanConfig.lastUpdated}`);
    console.log(`  Download groups: ${Object.keys(wanConfig.downloads).join(', ')}`);
    console.log(`  Workflow dependencies: ${Object.keys(wanConfig.workflowDependencies).join(', ')}`);
    console.log('  ✓ Configuration loaded\n');

    // Test 2: Get required files for a workflow
    console.log('Test 2: Getting required files for text-to-video (lightning)...');
    const t2vFiles = loader.getRequiredFilesForWorkflow('wan_v2.2-14b-fp8-lightning_text-to-video');
    console.log(`  Required files: ${t2vFiles.length}`);
    for (const file of t2vFiles.slice(0, 3)) {
      console.log(`    - ${file.tensorFile} (${(file.bytes / 1e9).toFixed(2)} GB)`);
    }
    if (t2vFiles.length > 3) {
      console.log(`    ... and ${t2vFiles.length - 3} more`);
    }
    console.log('  ✓ Required files retrieved\n');

    // Test 3: Get all workflow IDs
    console.log('Test 3: Getting all workflow IDs...');
    const allWorkflows = loader.getAllWorkflowIds();
    console.log(`  Workflows: ${allWorkflows.join(', ')}`);
    console.log('  ✓ All workflow IDs retrieved\n');

    // Test 4: Check downloaded models (will show missing since we're not in ComfyUI dir)
    console.log('Test 4: Checking downloaded models...');
    const comfyRoot = process.cwd().replace(/[\\/]worker$/, '');
    console.log(`  ComfyUI root: ${comfyRoot}`);
    const modelStatus = loader.checkDownloadedModels(comfyRoot);
    const downloaded = Array.from(modelStatus.entries()).filter(([, exists]) => exists);
    const missing = Array.from(modelStatus.entries()).filter(([, exists]) => !exists);
    console.log(`  Downloaded: ${downloaded.length}`);
    console.log(`  Missing: ${missing.length}`);
    console.log('  ✓ Model status checked\n');

    // Test 5: Update available workflows
    console.log('Test 5: Updating available workflows...');
    const available = loader.updateAvailableWorkflows(comfyRoot);
    console.log(`  Available workflows: ${available.length > 0 ? available.join(', ') : '(none - models missing)'}`);
    console.log('  ✓ Available workflows updated\n');

    // Test 6: Check specific workflow availability
    console.log('Test 6: Checking workflow availability...');
    const t2vAvailable = loader.isWorkflowAvailable('wan_v2.2-14b-fp8-lightning_text-to-video');
    console.log(`  wan_v2.2-14b-fp8-lightning_text-to-video: ${t2vAvailable ? 'available' : 'not available'}`);
    console.log('  ✓ Workflow availability checked\n');

    console.log('=== All Config Loader Tests Passed ===');

  } catch (error: any) {
    console.error(`\nTest failed: ${error.message}`);
    if (error.message.includes('ENOTFOUND') || error.message.includes('ECONNREFUSED')) {
      console.log('\nNote: This test requires network access to the Sogni API.');
    }
    process.exit(1);
  }
}

runTest();

