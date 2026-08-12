#!/usr/bin/env node
/**
 * ==============================================================================
 * Sogni Fast Worker - Installer Packager
 * ==============================================================================
 * Creates distributable zip files for end users.
 *
 * This installer supports all Sogni Fast Worker variants:
 *   - Sogni Comfy Worker (Wan 2.2 video, Flux.2, Z-image Turbo)
 *   - Sogni Flux Worker (Flux Schnell, Flux.1 Krea, Chroma)
 *   - Sogni Stable Diffusion Worker (95+ SD models, Controlnets)
 *
 * Usage:
 *   npm run pack-installer          # Creates both Windows and Linux zips
 *   npm run pack-installer:windows  # Creates Windows zip only
 *   npm run pack-installer:linux    # Creates Linux archive only
 *   node scripts/pack-installer.js linux --no-upload  # Validate without publishing
 *
 * Output:
 *   ../dist/sogni-fast-worker-windows-{version}.zip
 *   ../dist/sogni-fast-worker-linux-{version}.zip
 * ==============================================================================
 */

import { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'fs';
import { join, dirname, basename } from 'path';
import { fileURLToPath } from 'url';
import { createGzip } from 'zlib';
import { pipeline } from 'stream/promises';
import { execSync } from 'child_process';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Configuration
const WORKER_ROOT = join(__dirname, '..');
const PROJECT_ROOT = join(WORKER_ROOT, '..');
const INSTALLER_DIR = join(PROJECT_ROOT, 'installer');
const DIST_DIR = join(PROJECT_ROOT, 'dist');

// Installer releases are independent from Docker worker releases. Read the
// installer-owned version so lifecycle-only fixes do not claim a worker image
// version that was never built or published.
const VERSION = readFileSync(join(INSTALLER_DIR, 'VERSION'), 'utf-8').trim();
if (!/^\d+\.\d+\.\d+$/.test(VERSION)) {
  throw new Error(`Invalid installer VERSION: ${VERSION}`);
}

// Files to include in the installer
const COMMON_FILES = [
  'docker-compose.yaml',
  'README.md',
  'VERSION',
  'check-installer-update.sh',
  'check-installer-update.bat',
  'worker-install.sh',
  'worker-install.bat',
  'worker-setup.bat',
  'worker-start.sh',
  'worker-start.bat',
  'worker-stop.sh',
  'worker-stop.bat',
  'worker-restart.sh',
  'worker-compose.sh',
  'worker-image-selector.ps1',
  'worker-debug.sh',
  'worker-debug.bat',
  'worker-uninstall.sh',
  'worker-uninstall.bat',
  'worker-update-checker.sh',
  'worker-update-checker.bat',
  'worker-update-controller.ps1',
  'worker-update-wait.ps1',
  'worker-startup.ps1',
  'worker-generator.sh',
  'worker-generator.bat',
];

// Linux installers through 1.0.159 enforce this exact top-level allowlist.
// Keep new Linux helpers inside one of these managed files unless a deliberate
// bridge-release migration has first updated every older installer. Changing
// this contract directly breaks automatic updates from deployed versions.
const LEGACY_COMPATIBLE_LINUX_FILES = [
  'docker-compose.yaml',
  'README.md',
  'VERSION',
  'check-installer-update.sh',
  'worker-debug.sh',
  'worker-generator.sh',
  'worker-install.sh',
  'worker-compose.sh',
  'worker-restart.sh',
  'worker-start.sh',
  'worker-stop.sh',
  'worker-uninstall.sh',
  'worker-update-checker.sh',
];

// Placeholder directories to create
const PLACEHOLDER_DIRS = [];

/**
 * Simple tar archive creator (no external dependencies)
 */
class TarArchive {
  constructor(outputPath) {
    this.outputPath = outputPath;
    this.entries = [];
  }

  addFile(name, content, mode = 0o644) {
    this.entries.push({ name, content, mode, type: 'file' });
  }

  addDirectory(name) {
    this.entries.push({ name: name.endsWith('/') ? name : name + '/', content: '', mode: 0o755, type: 'dir' });
  }

  _createHeader(name, size, mode, type) {
    const header = Buffer.alloc(512, 0);

    // Name (100 bytes)
    header.write(name.substring(0, 100), 0, 100);

    // Mode (8 bytes, octal)
    header.write(mode.toString(8).padStart(7, '0') + ' ', 100, 8);

    // UID (8 bytes)
    header.write('0000000 ', 108, 8);

    // GID (8 bytes)
    header.write('0000000 ', 116, 8);

    // Size (12 bytes, octal)
    header.write(size.toString(8).padStart(11, '0') + ' ', 124, 12);

    // Mtime (12 bytes)
    const mtime = Math.floor(Date.now() / 1000);
    header.write(mtime.toString(8).padStart(11, '0') + ' ', 136, 12);

    // Checksum placeholder (8 bytes)
    header.write('        ', 148, 8);

    // Type flag (1 byte)
    header.write(type === 'dir' ? '5' : '0', 156, 1);

    // Link name (100 bytes) - empty
    // Magic (6 bytes)
    header.write('ustar ', 257, 6);

    // Version (2 bytes)
    header.write('00', 263, 2);

    // Calculate checksum
    let checksum = 0;
    for (let i = 0; i < 512; i++) {
      checksum += header[i];
    }
    header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 8);

    return header;
  }

  async write() {
    const chunks = [];

    for (const entry of this.entries) {
      const content = Buffer.from(entry.content);
      const header = this._createHeader(entry.name, content.length, entry.mode, entry.type);
      chunks.push(header);

      if (content.length > 0) {
        chunks.push(content);
        // Pad to 512-byte boundary
        const padding = 512 - (content.length % 512);
        if (padding < 512) {
          chunks.push(Buffer.alloc(padding, 0));
        }
      }
    }

    // End of archive (two 512-byte zero blocks)
    chunks.push(Buffer.alloc(1024, 0));

    const tarData = Buffer.concat(chunks);

    // Gzip compress
    const gzip = createGzip();
    const output = createWriteStream(this.outputPath);

    return new Promise((resolve, reject) => {
      gzip.on('error', reject);
      output.on('error', reject);
      output.on('finish', resolve);

      gzip.pipe(output);
      gzip.end(tarData);
    });
  }
}

/**
 * Create a simple zip file (using store method - no compression)
 */
class ZipArchive {
  constructor(outputPath) {
    this.outputPath = outputPath;
    this.entries = [];
  }

  addFile(name, content) {
    this.entries.push({ name, content: Buffer.from(content) });
  }

  addDirectory(name) {
    const dirName = name.endsWith('/') ? name : name + '/';
    this.entries.push({ name: dirName, content: Buffer.alloc(0) });
  }

  _dosTime(date) {
    const hours = date.getHours();
    const minutes = date.getMinutes();
    const seconds = Math.floor(date.getSeconds() / 2);
    return (hours << 11) | (minutes << 5) | seconds;
  }

  _dosDate(date) {
    const year = date.getFullYear() - 1980;
    const month = date.getMonth() + 1;
    const day = date.getDate();
    return (year << 9) | (month << 5) | day;
  }

  _crc32(buffer) {
    let crc = 0xFFFFFFFF;
    const table = ZipArchive._crc32Table;
    for (let i = 0; i < buffer.length; i++) {
      crc = (crc >>> 8) ^ table[(crc ^ buffer[i]) & 0xFF];
    }
    return (crc ^ 0xFFFFFFFF) >>> 0;
  }

  static _crc32Table = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let j = 0; j < 8; j++) {
        c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      }
      table[i] = c;
    }
    return table;
  })();

  async write() {
    const localHeaders = [];
    const centralHeaders = [];
    let offset = 0;
    const now = new Date();

    for (const entry of this.entries) {
      const isDir = entry.name.endsWith('/');
      const crc = isDir ? 0 : this._crc32(entry.content);
      const size = entry.content.length;

      // Local file header
      const localHeader = Buffer.alloc(30 + entry.name.length);
      localHeader.writeUInt32LE(0x04034b50, 0); // Local file header signature
      localHeader.writeUInt16LE(20, 4); // Version needed
      localHeader.writeUInt16LE(0, 6); // General purpose bit flag
      localHeader.writeUInt16LE(0, 8); // Compression method (store)
      localHeader.writeUInt16LE(this._dosTime(now), 10); // Last mod time
      localHeader.writeUInt16LE(this._dosDate(now), 12); // Last mod date
      localHeader.writeUInt32LE(crc, 14); // CRC-32
      localHeader.writeUInt32LE(size, 18); // Compressed size
      localHeader.writeUInt32LE(size, 22); // Uncompressed size
      localHeader.writeUInt16LE(entry.name.length, 26); // File name length
      localHeader.writeUInt16LE(0, 28); // Extra field length
      localHeader.write(entry.name, 30); // File name

      localHeaders.push({ header: localHeader, content: entry.content, offset });

      // Central directory header
      const centralHeader = Buffer.alloc(46 + entry.name.length);
      centralHeader.writeUInt32LE(0x02014b50, 0); // Central file header signature
      centralHeader.writeUInt16LE(20, 4); // Version made by
      centralHeader.writeUInt16LE(20, 6); // Version needed
      centralHeader.writeUInt16LE(0, 8); // General purpose bit flag
      centralHeader.writeUInt16LE(0, 10); // Compression method
      centralHeader.writeUInt16LE(this._dosTime(now), 12); // Last mod time
      centralHeader.writeUInt16LE(this._dosDate(now), 14); // Last mod date
      centralHeader.writeUInt32LE(crc, 16); // CRC-32
      centralHeader.writeUInt32LE(size, 20); // Compressed size
      centralHeader.writeUInt32LE(size, 24); // Uncompressed size
      centralHeader.writeUInt16LE(entry.name.length, 28); // File name length
      centralHeader.writeUInt16LE(0, 30); // Extra field length
      centralHeader.writeUInt16LE(0, 32); // File comment length
      centralHeader.writeUInt16LE(0, 34); // Disk number start
      centralHeader.writeUInt16LE(0, 36); // Internal file attributes
      centralHeader.writeUInt32LE(isDir ? 0x10 : 0, 38); // External file attributes
      centralHeader.writeUInt32LE(offset, 42); // Relative offset of local header
      centralHeader.write(entry.name, 46); // File name

      centralHeaders.push(centralHeader);

      offset += localHeader.length + entry.content.length;
    }

    const centralDirOffset = offset;
    let centralDirSize = 0;
    for (const h of centralHeaders) {
      centralDirSize += h.length;
    }

    // End of central directory
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0); // End of central dir signature
    eocd.writeUInt16LE(0, 4); // Number of this disk
    eocd.writeUInt16LE(0, 6); // Disk with central directory
    eocd.writeUInt16LE(this.entries.length, 8); // Entries on this disk
    eocd.writeUInt16LE(this.entries.length, 10); // Total entries
    eocd.writeUInt32LE(centralDirSize, 12); // Central directory size
    eocd.writeUInt32LE(centralDirOffset, 16); // Central directory offset
    eocd.writeUInt16LE(0, 20); // Comment length

    // Write all parts
    const output = createWriteStream(this.outputPath);
    return new Promise((resolve, reject) => {
      output.on('error', reject);
      output.on('finish', resolve);

      for (const { header, content } of localHeaders) {
        output.write(header);
        output.write(content);
      }
      for (const h of centralHeaders) {
        output.write(h);
      }
      output.end(eocd);
    });
  }
}

/**
 * Create installer package for a specific platform
 */
async function createPackage(platform) {
  const isWindows = platform === 'windows';
  const prefix = 'sogni-fast-worker';
  const ext = isWindows ? 'zip' : 'tar.gz';
  const filename = `${prefix}-${platform}-${VERSION}.${ext}`;
  const outputPath = join(DIST_DIR, filename);

  console.log(`\n📦 Creating ${platform} installer: ${filename}`);

  // Ensure dist directory exists
  if (!existsSync(DIST_DIR)) {
    mkdirSync(DIST_DIR, { recursive: true });
  }

  const archive = isWindows ? new ZipArchive(outputPath) : new TarArchive(outputPath);
  const archivePrefix = `${prefix}/`;

  // Add placeholder directories
  for (const dir of PLACEHOLDER_DIRS) {
    archive.addDirectory(archivePrefix + dir);
  }

  // Filter files by platform
  const platformFiles = isWindows
    ? COMMON_FILES.filter(file => {
        // Always include common files (no extension or .yaml/.md).
        if (!file.includes('.') || file.endsWith('.yaml') || file.endsWith('.md')) {
          return true;
        }
        // Windows includes batch entry points and their PowerShell helpers.
        return file.endsWith('.bat') || file.endsWith('.ps1');
      })
    : LEGACY_COMPATIBLE_LINUX_FILES;

  const missingFiles = platformFiles.filter(file => !existsSync(join(INSTALLER_DIR, file)));
  if (missingFiles.length > 0) {
    throw new Error(`Cannot package ${platform}: missing required installer files: ${missingFiles.join(', ')}`);
  }

  // Add installer files
  for (const file of platformFiles) {
    const srcPath = join(INSTALLER_DIR, file);
    let content = readFileSync(srcPath, 'utf-8');

    // For shell scripts on Linux, ensure Unix line endings
    if (!isWindows && file.endsWith('.sh')) {
      content = content.replace(/\r\n/g, '\n');
    }

    // Make shell scripts executable (mode 755)
    const mode = file.endsWith('.sh') ? 0o755 : 0o644;

    if (archive instanceof TarArchive) {
      archive.addFile(archivePrefix + file, content, mode);
    } else {
      archive.addFile(archivePrefix + file, content);
    }

    console.log(`  ✅ ${file}`);
  }

  // Write the archive
  await archive.write();
  const stats = statSync(outputPath);
  const sizeMB = (stats.size / 1024 / 1024).toFixed(2);

  console.log(`\n✅ Created: ${outputPath}`);
  console.log(`   Size: ${sizeMB} MB`);

  return outputPath;
}

/**
 * Upload package to R2 via rclone
 */
async function uploadToR2(packagePath) {
  const packageName = basename(packagePath);

  console.log(`\n📤 Uploading ${packageName} to R2...`);

  try {
    // Check if rclone is installed
    try {
      execSync('which rclone', { stdio: 'pipe' });
    } catch (error) {
      console.log('⚠️  rclone not found - skipping upload');
      console.log('   Install rclone: https://rclone.org/install/');
      return false;
    }

    // Upload to R2
    const cmd = `rclone copy "${packagePath}" sogni-r2:safetensor-sogni-ai/workers/ --update --progress`;
    execSync(cmd, { stdio: 'inherit' });

    console.log(`✅ Uploaded: ${packageName}`);
    return true;
  } catch (error) {
    console.error(`❌ Upload failed: ${error.message}`);
    return false;
  }
}

/**
 * Main entry point
 */
async function main() {
  console.log('╔══════════════════════════════════════════════════════════════╗');
  console.log('║        Sogni Fast Worker - Installer Packager                ║');
  console.log('╚══════════════════════════════════════════════════════════════╝');
  console.log(`\nVersion: ${VERSION}`);
  console.log(`Source:  ${INSTALLER_DIR}`);
  console.log(`Output:  ${DIST_DIR}`);

  const args = process.argv.slice(2);
  const uploadEnabled = !args.includes('--no-upload');
  const platform = args.find(arg => !arg.startsWith('--'))?.toLowerCase();

  const packages = [];

  if (!platform || platform === 'all') {
    packages.push(await createPackage('windows'));
    packages.push(await createPackage('linux'));
  } else if (platform === 'windows') {
    packages.push(await createPackage('windows'));
  } else if (platform === 'linux') {
    packages.push(await createPackage('linux'));
  } else {
    console.error(`Unknown platform: ${platform}`);
    console.error('Usage: npm run pack-installer [windows|linux|all] [--no-upload]');
    process.exit(1);
  }

  console.log('\n╔══════════════════════════════════════════════════════════════╗');
  console.log('║                    Packaging Complete!                        ║');
  console.log('╚══════════════════════════════════════════════════════════════╝');
  console.log('\nCreated packages:');
  for (const pkg of packages) {
    console.log(`  • ${basename(pkg)}`);
  }

  if (!uploadEnabled) {
    console.log('\nUpload skipped (--no-upload).');
    return;
  }

  // Upload to R2
  console.log('\n╔══════════════════════════════════════════════════════════════╗');
  console.log('║                   Uploading to R2 CDN                         ║');
  console.log('╚══════════════════════════════════════════════════════════════╝');

  let uploadedCount = 0;
  for (const pkg of packages) {
    if (await uploadToR2(pkg)) {
      uploadedCount++;
    }
  }

  if (uploadedCount === packages.length) {
    console.log('\n✅ All packages uploaded successfully!');
  } else {
    throw new Error(`Installer release incomplete: ${uploadedCount}/${packages.length} packages uploaded`);
  }
}

main().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
