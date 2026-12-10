'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

let cachedSecret = null;

/**
 * Master secret for payload encryption at rest. Prefer PAYLOAD_SECRET so
 * payloads survive redeploys; otherwise a random key is generated once in
 * DATA_DIR (set a volume or use PAYLOAD_SECRET in production).
 */
function getSecret(dataDir) {
  if (cachedSecret) return cachedSecret;

  if (process.env.PAYLOAD_SECRET) {
    cachedSecret = crypto.createHash('sha256').update(process.env.PAYLOAD_SECRET).digest();
    return cachedSecret;
  }

  fs.mkdirSync(dataDir, {recursive: true});
  const file = path.join(dataDir, 'payload.key');

  if (fs.existsSync(file)) {
    cachedSecret = fs.readFileSync(file);
  } else {
    cachedSecret = crypto.randomBytes(32);
    fs.writeFileSync(file, cachedSecret, {mode: 0o600});
  }

  return cachedSecret;
}

function keyFor(secret, buildId) {
  return crypto.createHmac('sha256', secret).update(String(buildId)).digest();
}

function encrypt(secret, buildId, text) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyFor(secret, buildId), iv);
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(text, 'latin1')), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64');
}

function decrypt(secret, buildId, data) {
  const buffer = Buffer.from(data, 'base64');
  const iv = buffer.subarray(0, 12);
  const tag = buffer.subarray(12, 28);
  const ciphertext = buffer.subarray(28);

  const decipher = crypto.createDecipheriv('aes-256-gcm', keyFor(secret, buildId), iv);
  decipher.setAuthTag(tag);

  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('latin1');
}

/** Deterministic per-chunk access token; only the server can compute it. */
function chunkToken(secret, buildId, index) {
  return crypto.createHmac('sha256', secret)
    .update(`chunk:${buildId}:${index}`)
    .digest('base64url')
    .slice(0, 24);
}

module.exports = {getSecret, encrypt, decrypt, chunkToken};
