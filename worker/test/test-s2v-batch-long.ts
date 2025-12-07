/**
 * Test script for S2V Batch Long workflow (~33 seconds, 7 batches)
 * 
 * Tests the extended batch workflow for generating longer videos
 * using download-12.jpg with dancing/singing prompt
 */

import WebSocket from 'ws';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const COMFY_URL = 'http://127.0.0.1:8188';
const COMFY_WS = 'ws://127.0.0.1:8188/ws';

interface ComfyPromptResponse {
  prompt_id: string;
  number: number;
  node_errors: Record<string, unknown>;
}

async function loadWorkflow(): Promise<Record<string, unknown>> {
  const workflowPath = path.join(__dirname, '../../workflows/wan2.2/s2v_batch_4x_full.json');
  const content = fs.readFileSync(workflowPath, 'utf-8');
  return JSON.parse(content);
}

async function queuePrompt(prompt: Record<string, unknown>): Promise<ComfyPromptResponse> {
  const response = await fetch(`${COMFY_URL}/prompt`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt })
  });
  
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Failed to queue prompt: ${response.status} ${text}`);
  }
  
  return response.json();
}

async function waitForCompletion(promptId: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(COMFY_WS);
    const startTime = Date.now();
    let lastProgress = '';
    
    ws.on('open', () => {
      console.log('Connected to ComfyUI WebSocket');
    });
    
    ws.on('message', (data: Buffer) => {
      try {
        const message = JSON.parse(data.toString());
        
        if (message.type === 'progress') {
          const { value, max, node } = message.data;
          const percent = Math.round((value / max) * 100);
          const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
          const progress = `[${elapsed}s] Progress: ${value}/${max} (${percent}%) - Node: ${node}`;
          if (progress !== lastProgress) {
            console.log(progress);
            lastProgress = progress;
          }
        }
        
        if (message.type === 'executing') {
          if (message.data.node) {
            console.log(`Executing node: ${message.data.node}`);
          }
          if (message.data.prompt_id === promptId && !message.data.node) {
            const totalTime = ((Date.now() - startTime) / 1000).toFixed(2);
            console.log(`\n✅ Workflow completed in ${totalTime}s`);
            ws.close();
            resolve();
          }
        }
        
        if (message.type === 'execution_error') {
          console.error('Execution error:', message.data);
          ws.close();
          reject(new Error('Execution failed'));
        }
      } catch (e) {
        // Ignore parse errors for binary messages
      }
    });
    
    ws.on('error', (err) => {
      reject(err);
    });
    
    // 3 hour timeout for long generation
    setTimeout(() => {
      ws.close();
      reject(new Error('Timeout waiting for completion (3 hours)'));
    }, 3 * 60 * 60 * 1000);
  });
}

async function main() {
  console.log('='.repeat(60));
  console.log('S2V Batch Test - 19 seconds (4 batches, 305 frames)');
  console.log('='.repeat(60));
  console.log('');
  console.log('Configuration:');
  console.log('  Image: download-12.jpg');
  console.log('  Audio: ghosttown-djs_-_my-boo-hitmans-mix.m4a (starting at 16s)');
  console.log('  Duration: ~19 seconds (305 frames @ 16fps)');
  console.log('  Batches: 4 x 77 frames');
  console.log('  Quality: Full (20 steps, cfg=6.0)');
  console.log('');
  
  // Load workflow
  const workflow = await loadWorkflow();
  
  // Configure the workflow
  const seed = Math.floor(Math.random() * 1000000000000);
  
  // Set prompt - dancing and singing passionately
  const positivePrompt = "A person dancing joyfully, having fun, singing passionately with expressive movements, energetic performance, dynamic motion, high quality, smooth motion, cinematic lighting, vibrant atmosphere";
  
  // Update nodes
  // Positive prompt (node 93)
  (workflow['93'] as any).inputs.text = positivePrompt;
  
  // Reference image (node 97)
  (workflow['97'] as any).inputs.image = 'download-12.jpg';
  
  // Audio file (node 119)
  (workflow['119'] as any).inputs.audio = 'ghosttown-djs_-_my-boo-hitmans-mix.m4a';
  
  // Audio start at 16s, duration 19.0625s (node 121)
  (workflow['121'] as any).inputs.start_index = 16.0;
  (workflow['121'] as any).inputs.duration = 19.0625;
  
  // Set seeds for all KSampler nodes (incrementing)
  (workflow['86'] as any).inputs.seed = seed;      // Batch 1
  (workflow['131'] as any).inputs.seed = seed + 1; // Batch 2
  (workflow['134'] as any).inputs.seed = seed + 2; // Batch 3
  (workflow['145'] as any).inputs.seed = seed + 3; // Batch 4
  
  // Set resolution
  const width = 1024;
  const height = 1024;
  (workflow['98'] as any).inputs.width = width;
  (workflow['98'] as any).inputs.height = height;
  
  console.log(`Prompt: "${positivePrompt.substring(0, 80)}..."`);
  console.log(`Seed: ${seed}`);
  console.log(`Resolution: ${width}x${height}`);
  console.log('');
  
  // Queue the prompt
  console.log('Queueing workflow...');
  const startTime = Date.now();
  
  try {
    const result = await queuePrompt(workflow);
    console.log(`Prompt ID: ${result.prompt_id}`);
    
    if (Object.keys(result.node_errors).length > 0) {
      console.error('Node errors:', result.node_errors);
      process.exit(1);
    }
    
    console.log('');
    console.log('Generating video (this will take a while for 4 batches)...');
    console.log('');
    
    await waitForCompletion(result.prompt_id);
    
    const totalTime = ((Date.now() - startTime) / 1000).toFixed(2);
    console.log('');
    console.log('='.repeat(60));
    console.log(`✅ SUCCESS! Total time: ${totalTime}s`);
    console.log('='.repeat(60));
    console.log('');
    console.log('Check output/video/ for the generated video');
    
  } catch (error) {
    console.error('❌ Error:', error);
    process.exit(1);
  }
}

main();

