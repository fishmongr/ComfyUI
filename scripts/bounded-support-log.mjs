#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';

const logPath = '/data/support/runtime.log';
const previousPath = `${logPath}.1`;
const configuredBytes = Number(process.env.COMFY_SUPPORT_LOG_MAX_BYTES);
const maxBytes = Number.isFinite(configuredBytes)
  ? Math.max(1024 * 1024, Math.min(configuredBytes, 100 * 1024 * 1024))
  : 16 * 1024 * 1024;

fs.mkdirSync(path.dirname(logPath), { recursive: true, mode: 0o700 });

let descriptor = fs.openSync(logPath, 'a', 0o600);
let currentBytes = fs.fstatSync(descriptor).size;
let stdoutBackpressured = false;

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

  try {
    // Pipes normally split large writes, but retain only the newest bytes even
    // if one unexpectedly large chunk arrives.
    const retained = buffer.length > maxBytes ? buffer.subarray(buffer.length - maxBytes) : buffer;
    rotateIfNeeded(retained.length);
    currentBytes += fs.writeSync(descriptor, retained);
  } catch {
    // Runtime log capture is support-only and must not crash a render worker.
  }
}

process.stdout.on('error', () => {
  stdoutBackpressured = true;
});
process.stdin.on('data', writeChunk);
process.stdin.on('end', () => {
  try {
    fs.closeSync(descriptor);
  } catch {
    // Already closed during process teardown.
  }
});
process.stdin.resume();
