#!/usr/bin/env node
/**
 * ==============================================================================
 * Production Build Script
 * ==============================================================================
 * Bundles all compiled JavaScript into a single minified and obfuscated file.
 *
 * Process:
 * 1. Bundle all dist/*.js files into single worker.js using esbuild
 * 2. Obfuscate the bundled file
 * 3. Clean up intermediate files (individual .js files)
 *
 * Output: dist/worker.js (single obfuscated bundle)
 * ==============================================================================
 */

import { build } from 'esbuild';
import { readFileSync, writeFileSync, rmSync, existsSync, readdirSync, statSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import JavaScriptObfuscator from 'javascript-obfuscator';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const WORKER_ROOT = join(__dirname, '..');
const DIST_DIR = join(WORKER_ROOT, 'dist');
const ENTRY_POINT = join(DIST_DIR, 'main', 'index.js');
const OUTPUT_FILE = join(DIST_DIR, 'worker.js');
const PACKAGE_JSON = join(WORKER_ROOT, 'package.json');

// Read version from package.json at build time
const packageJson = JSON.parse(readFileSync(PACKAGE_JSON, 'utf-8'));
const WORKER_VERSION = packageJson.version;

// Obfuscation configuration - aggressive settings for production
const OBFUSCATION_OPTIONS = {
  // Keep release fingerprints reproducible across clean builds. The
  // javascript-obfuscator default (seed: 0) intentionally uses an unseeded
  // random generator, so identical source otherwise produces different
  // worker.js bytes and therefore different external integrity hashes.
  seed: 0x534f474e,
  compact: true,
  simplify: true,

  // Control flow obfuscation
  controlFlowFlattening: true,
  controlFlowFlatteningThreshold: 0.75,

  // Dead code injection
  deadCodeInjection: true,
  deadCodeInjectionThreshold: 0.4,

  // String obfuscation
  stringArray: true,
  stringArrayEncoding: ['rc4'],
  stringArrayThreshold: 0.75,
  rotateStringArray: true,
  shuffleStringArray: true,
  splitStrings: true,
  splitStringsChunkLength: 5,

  // Identifier obfuscation
  identifierNamesGenerator: 'hexadecimal',
  renameGlobals: false,

  // Number obfuscation
  numbersToExpressions: true,

  // Transform object keys
  transformObjectKeys: true,

  // Unicode escape
  unicodeEscapeSequence: true,

  // Target environment
  target: 'node',

  // No source maps
  sourceMap: false,
};

/**
 * Recursively delete a directory
 */
function deleteDirectory(dirPath) {
  if (existsSync(dirPath)) {
    rmSync(dirPath, { recursive: true, force: true });
  }
}

/**
 * Delete all .js and .js.map files in dist except worker.js
 */
function cleanupIntermediateFiles() {
  const filesToKeep = new Set(['worker.js']);

  function cleanDir(dir) {
    const entries = readdirSync(dir);

    for (const entry of entries) {
      const fullPath = join(dir, entry);
      const stat = statSync(fullPath);

      if (stat.isDirectory()) {
        cleanDir(fullPath);
        // Remove empty directories
        try {
          const remaining = readdirSync(fullPath);
          if (remaining.length === 0) {
            rmSync(fullPath, { recursive: true });
          }
        } catch (e) {
          // Directory already removed
        }
      } else if (entry.endsWith('.js') || entry.endsWith('.js.map')) {
        if (!filesToKeep.has(entry)) {
          rmSync(fullPath);
        }
      }
    }
  }

  cleanDir(DIST_DIR);
}

async function main() {
  console.log('╔══════════════════════════════════════════════════════════════╗');
  console.log('║              Production Build                                ║');
  console.log('╚══════════════════════════════════════════════════════════════╝');

  // Step 1: Bundle with esbuild
  console.log('\n📦 Step 1: Bundling with esbuild...');

  try {
    await build({
      entryPoints: [ENTRY_POINT],
      bundle: true,
      platform: 'node',
      target: 'node20',
      format: 'esm',
      outfile: OUTPUT_FILE,
      minify: true,
      treeShaking: true,
      // Keep dynamic imports external (for config files, etc.)
      packages: 'external',
      // Inject version and package path at build time
      define: {
        '__BUNDLED_VERSION__': JSON.stringify(WORKER_VERSION),
        '__BUNDLED_PACKAGE_PATH__': JSON.stringify('../package.json'),
      },
      // Banner to handle __dirname/__filename in ESM
      banner: {
        js: `
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import { dirname } from 'path';
const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
`.trim(),
      },
    });

    const bundleSize = statSync(OUTPUT_FILE).size;
    console.log(`   ✅ Bundle created: ${(bundleSize / 1024).toFixed(1)} KB`);
  } catch (error) {
    console.error('   ❌ Bundling failed:', error.message);
    process.exit(1);
  }

  // Step 2: Obfuscate the bundle
  console.log('\n🔒 Step 2: Obfuscating bundle...');

  try {
    const bundleCode = readFileSync(OUTPUT_FILE, 'utf-8');
    const obfuscated = JavaScriptObfuscator.obfuscate(bundleCode, OBFUSCATION_OPTIONS);
    writeFileSync(OUTPUT_FILE, obfuscated.getObfuscatedCode());

    const obfuscatedSize = statSync(OUTPUT_FILE).size;
    console.log(`   ✅ Obfuscated: ${(obfuscatedSize / 1024).toFixed(1)} KB`);
  } catch (error) {
    console.error('   ❌ Obfuscation failed:', error.message);
    process.exit(1);
  }

  // Step 3: Clean up intermediate files
  console.log('\n🧹 Step 3: Cleaning up intermediate files...');

  try {
    cleanupIntermediateFiles();
    console.log('   ✅ Intermediate files removed');
  } catch (error) {
    console.error('   ❌ Cleanup failed:', error.message);
    process.exit(1);
  }

  // Final summary
  const finalSize = statSync(OUTPUT_FILE).size;
  console.log('\n' + '─'.repeat(60));
  console.log(`✅ Build complete: dist/worker.js (${(finalSize / 1024).toFixed(1)} KB)`);
  console.log('─'.repeat(60));
}

main().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
