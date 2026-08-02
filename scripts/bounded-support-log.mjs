#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';

const logPath = '/data/support/runtime.log';
const previousPath = `${logPath}.1`;
const maxBytes = 1024 * 1024;
const flushIntervalMs = 5_000;

fs.mkdirSync(path.dirname(logPath), { recursive: true, mode: 0o700 });

function clampExistingFile(filePath) {
  let source;
  try {
    const stats = fs.statSync(filePath);
    if (stats.size <= maxBytes) return;

    source = fs.openSync(filePath, 'r');
    const retained = Buffer.alloc(maxBytes);
    fs.readSync(source, retained, 0, maxBytes, stats.size - maxBytes);
    fs.closeSync(source);
    source = undefined;
    fs.writeFileSync(filePath, retained, { mode: 0o600 });
  } catch {
    if (source !== undefined) {
      try {
        fs.closeSync(source);
      } catch {
        // Best-effort startup clamp; normal rotation still enforces the bound.
      }
    }
  }
}

// Older builds retained larger segments. Clamp them once at startup so an
// upgrade immediately honors the fixed 1 MiB-per-file budget.
clampExistingFile(previousPath);
clampExistingFile(logPath);

let descriptor = fs.openSync(logPath, 'a', 0o600);
let currentBytes = fs.fstatSync(descriptor).size;
let stdoutBackpressured = false;
let pendingChunks = [];
let pendingBytes = 0;
let flushTimer;

process.stdout.on('drain', () => {
  stdoutBackpressured = false;
});

function rotateIfNeeded(incomingBytes) {
  if (currentBytes + incomingBytes <= maxBytes) return;

  fs.closeSync(descriptor);
  let rotated = false;
  try {
    fs.rmSync(previousPath, { force: true });
    fs.renameSync(logPath, previousPath);
    rotated = true;
  } catch {
    // If rotation is unavailable, truncate the current segment instead of
    // allowing a support-only file to grow without a bound.
  }
  descriptor = fs.openSync(logPath, rotated ? 'a' : 'w', 0o600);
  currentBytes = fs.fstatSync(descriptor).size;
}

function writeAll(buffer) {
  let offset = 0;
  while (offset < buffer.length) {
    const written = fs.writeSync(descriptor, buffer, offset, buffer.length - offset);
    if (written <= 0) throw new Error('Unable to append support log');
    offset += written;
  }
  currentBytes += offset;
}

function cancelScheduledFlush() {
  if (flushTimer === undefined) return;
  clearTimeout(flushTimer);
  flushTimer = undefined;
}

function flushPending() {
  cancelScheduledFlush();
  if (pendingBytes === 0) return;

  // Raw byte chunks are joined only at flush time. There is no decoding,
  // parsing, formatting, redaction, or per-line processing in this process.
  let retained = Buffer.concat(pendingChunks, pendingBytes);
  pendingChunks = [];
  pendingBytes = 0;

  if (retained.length > maxBytes) {
    retained = retained.subarray(retained.length - maxBytes);
  }

  try {
    rotateIfNeeded(retained.length);
    writeAll(retained);
  } catch {
    // Runtime log capture is support-only and must not crash a render worker.
  }
}

function scheduleFlush() {
  if (flushTimer !== undefined) return;
  flushTimer = setTimeout(() => {
    flushTimer = undefined;
    flushPending();
  }, flushIntervalMs);
  flushTimer.unref();
}

function queueLocalCopy(buffer) {
  const retained = buffer.length > maxBytes
    ? buffer.subarray(buffer.length - maxBytes)
    : buffer;

  // A single oversized pipe chunk supersedes older buffered data because only
  // the newest 1 MiB can fit in the active segment.
  if (retained.length === maxBytes) {
    pendingChunks = [retained];
    pendingBytes = retained.length;
  } else {
    pendingChunks.push(retained);
    pendingBytes += retained.length;
  }

  // Idle workers have no timer and perform no file I/O. Light traffic produces
  // at most one append every five seconds. A full 1 MiB buffer flushes early so
  // memory stays bounded during unusually noisy periods.
  if (pendingBytes >= maxBytes) {
    flushPending();
  } else {
    scheduleFlush();
  }
}

function writeChunk(chunk) {
  const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  if (!stdoutBackpressured) {
    try {
      // Do not keep appending to Node's stdout buffer if Docker's log consumer
      // falls behind. The bounded on-node copy still receives every chunk.
      stdoutBackpressured = !process.stdout.write(buffer);
    } catch {
      // Docker's stdout can disappear during shutdown; retain the local copy.
      stdoutBackpressured = true;
    }
  }
  queueLocalCopy(buffer);
}

process.stdout.on('error', () => {
  stdoutBackpressured = true;
});
process.stdin.on('data', writeChunk);
process.stdin.on('end', () => {
  flushPending();
  try {
    fs.closeSync(descriptor);
  } catch {
    // Already closed during process teardown.
  }
});
process.stdin.resume();
