'use strict';

const path = require('path');

function int(value, fallback) {
  const parsed = parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function bool(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  return !['0', 'false', 'no', 'off'].includes(String(value).toLowerCase());
}

const dataDir = process.env.DATA_DIR || path.join(__dirname, '..', 'data');

module.exports = {
  port: int(process.env.PORT, 8080),
  adminToken: process.env.ADMIN_TOKEN || '',
  dataDir,
  publicUrl: (process.env.PUBLIC_URL || '').replace(/\/+$/, ''),

  // IronBrew3 executable: an explicit path, or auto-downloaded.
  ib3Binary: process.env.IB3_BINARY || '',
  ib3BinaryUrl: process.env.IB3_BINARY_URL || '',
  ib3Repo: process.env.IB3_REPO || 'Quan3s/ironbrew3',

  // Payload storage: "local" (default) or "gist".
  payloadStorage: (process.env.PAYLOAD_STORAGE || 'local').toLowerCase(),
  githubToken: process.env.GITHUB_TOKEN || '',

  requireKey: bool(process.env.REQUIRE_KEY, true),
  maxBuildsPerKey: int(process.env.MAX_BUILDS_PER_KEY, 100),
  buildTimeoutMs: int(process.env.BUILD_TIMEOUT_MS, 180000),
  maxSourceBytes: int(process.env.MAX_SOURCE_BYTES, 1024 * 1024),
  defaultKeyDays: int(process.env.DEFAULT_KEY_DAYS, 0),

  // Server-held payload protocol.
  chunkCount: Math.max(1, int(process.env.CHUNK_COUNT, 4)),
  chunkReplays: Math.max(1, int(process.env.CHUNK_REPLAYS, 2)),
  powBits: Math.max(0, int(process.env.POW_BITS, 10))
};
