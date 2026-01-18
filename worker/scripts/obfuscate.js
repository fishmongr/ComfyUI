#!/usr/bin/env node
/**
 * ==============================================================================
 * Code Obfuscation Script
 * ==============================================================================
 * Obfuscates compiled JavaScript files in dist/ to make reverse engineering
 * and tampering more difficult.
 *
 * Run automatically as part of `npm run build`.
 * ==============================================================================
 */

import { readFileSync, writeFileSync, readdirSync, statSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import JavaScriptObfuscator from 'javascript-obfuscator';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const DIST_DIR = join(__dirname, '..', 'dist');

// Obfuscation configuration optimized for Node.js ESM
const OBFUSCATION_OPTIONS = {
  // Core obfuscation
  compact: true,
  simplify: true,

  // Control flow obfuscation (makes code harder to follow)
  controlFlowFlattening: true,
  controlFlowFlatteningThreshold: 0.5,

  // Dead code injection (adds fake code paths)
  deadCodeInjection: true,
  deadCodeInjectionThreshold: 0.2,

  // String obfuscation (hides string literals)
  stringArray: true,
  stringArrayEncoding: ['base64'],
  stringArrayThreshold: 0.5,
  rotateStringArray: true,
  shuffleStringArray: true,
  splitStrings: true,
  splitStringsChunkLength: 10,

  // Identifier obfuscation
  identifierNamesGenerator: 'hexadecimal',
  renameGlobals: false,  // Keep false for ESM compatibility

  // Number obfuscation
  numbersToExpressions: true,

  // Debugging protection
  debugProtection: false,  // Can cause issues in production
  disableConsoleOutput: false,  // Keep logs working

  // Self-defending (anti-tampering)
  selfDefending: false,  // Can cause issues with ESM

  // Target environment
  target: 'node',

  // Keep imports/exports working
  sourceMap: false,

  // Seed for reproducible builds (optional)
  seed: 0,
};

/**
 * Recursively find all .js files in a directory
 */
function findJsFiles(dir, files = []) {
  const entries = readdirSync(dir);

  for (const entry of entries) {
    const fullPath = join(dir, entry);
    const stat = statSync(fullPath);

    if (stat.isDirectory()) {
      findJsFiles(fullPath, files);
    } else if (entry.endsWith('.js')) {
      files.push(fullPath);
    }
  }

  return files;
}

/**
 * Obfuscate a single file
 */
function obfuscateFile(filePath) {
  const relativePath = filePath.replace(DIST_DIR + '/', '');

  try {
    const code = readFileSync(filePath, 'utf-8');

    // Skip empty files
    if (!code.trim()) {
      console.log(`  ⏭️  ${relativePath} (empty)`);
      return true;
    }

    // Obfuscate
    const result = JavaScriptObfuscator.obfuscate(code, OBFUSCATION_OPTIONS);
    const obfuscatedCode = result.getObfuscatedCode();

    // Write back
    writeFileSync(filePath, obfuscatedCode);

    const originalSize = Buffer.byteLength(code, 'utf-8');
    const newSize = Buffer.byteLength(obfuscatedCode, 'utf-8');
    const ratio = (newSize / originalSize * 100).toFixed(0);

    console.log(`  ✅ ${relativePath} (${ratio}% of original)`);
    return true;
  } catch (error) {
    console.error(`  ❌ ${relativePath}: ${error.message}`);
    return false;
  }
}

/**
 * Main entry point
 */
async function main() {
  console.log('╔══════════════════════════════════════════════════════════════╗');
  console.log('║              Code Obfuscation                                ║');
  console.log('╚══════════════════════════════════════════════════════════════╝');
  console.log(`\nSource: ${DIST_DIR}`);

  const files = findJsFiles(DIST_DIR);
  console.log(`\nFound ${files.length} JavaScript files to obfuscate:\n`);

  let successCount = 0;
  let failCount = 0;

  for (const file of files) {
    if (obfuscateFile(file)) {
      successCount++;
    } else {
      failCount++;
    }
  }

  console.log('\n' + '─'.repeat(60));
  console.log(`✅ Obfuscated: ${successCount} files`);
  if (failCount > 0) {
    console.log(`❌ Failed: ${failCount} files`);
    process.exit(1);
  }
  console.log('\nObfuscation complete!');
}

main().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
