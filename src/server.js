'use strict';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const config = require('./config');
const {Store} = require('./store');
const {build} = require('./builder');
const {buildLoader} = require('./loader');
const {createPayloadGist, readPayloadGist, deletePayloadGist} = require('./gist');
const {getSecret, encrypt, decrypt, chunkToken} = require('./crypto');
const {checksum, validPow} = require('./checksum');

function sendJson(res, status, body) {
  const data = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store'
  });
  res.end(data);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];

    req.on('data', chunk => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('invalid JSON body'));
      }
    });

    req.on('error', reject);
  });
}

function isAdmin(req, url) {
  if (!config.adminToken) return false;
  const header = req.headers['x-admin-token'];
  return header === config.adminToken || url.searchParams.get('admin') === config.adminToken;
}

function publicBuild(record) {
  return {
    id: record.id,
    key: record.key,
    createdAt: record.createdAt,
    enabled: record.enabled,
    seed: record.seed,
    watermark: record.watermark,
    storage: record.storage,
    totalBytes: record.totalBytes,
    headBytes: record.headBytes,
    tailBytes: record.tailBytes,
    chunkCount: record.chunkCount,
    servedChunks: record.servedChunks,
    chunkFetches: record.chunkFetches
  };
}

function createServer({binary}) {
  const store = new Store(config.dataDir);
  const secret = getSecret(config.dataDir);
  const payloadDir = path.join(config.dataDir, 'payloads');
  fs.mkdirSync(payloadDir, {recursive: true});

  async function saveChunks(id, chunks) {
    const encrypted = chunks.map((content, index) => encrypt(secret, `${id}:${index}`, content));

    if (config.payloadStorage === 'gist') {
      const files = {};
      encrypted.forEach((content, index) => {
        files[`${id}-${index}.lua`] = content;
      });

      const gist = await createPayloadGist(id, files);
      return {storage: 'gist', gistId: gist.gistId, chunks: JSON.stringify(gist.filenames)};
    }

    const files = encrypted.map((content, index) => {
      const file = path.join(payloadDir, `${id}-${index}.payload`);
      fs.writeFileSync(file, content, 'utf8');
      return file;
    });

    return {storage: 'local', chunks: JSON.stringify(files)};
  }

  async function loadChunk(record, index) {
    const files = JSON.parse(record.chunks || '[]');
    const reference = files[index];

    if (!reference) throw new Error('missing chunk ' + index);

    const encrypted = record.storage === 'gist'
      ? await readPayloadGist(record.gistId, reference)
      : fs.readFileSync(reference, 'utf8');

    return decrypt(secret, `${record.id}:${index}`, encrypted);
  }

  async function removePayload(record) {
    if (!record) return;

    if (record.storage === 'gist' && record.gistId) {
      try {
        await deletePayloadGist(record.gistId);
      } catch (error) {
        console.error('[gist] delete failed:', error.message);
      }
    } else {
      for (const file of JSON.parse(record.chunks || '[]')) {
        if (fs.existsSync(file)) fs.unlinkSync(file);
      }
    }
  }

  function origin(req) {
    if (config.publicUrl) return config.publicUrl;
    const proto = (req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
    return `${proto}://${req.headers.host}`;
  }

  async function handle(req, res) {
    const url = new URL(req.url, origin(req));
    const parts = url.pathname.split('/').filter(Boolean);

    if (req.method === 'GET' && url.pathname === '/health') {
      return sendJson(res, 200, {ok: true, storage: config.payloadStorage});
    }

    if (req.method === 'GET' && url.pathname === '/') {
      const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'));
      res.writeHead(200, {'content-type': 'text/html; charset=utf-8'});
      return res.end(html);
    }

    // ---- build ----
    if (req.method === 'POST' && url.pathname === '/api/build') {
      const body = await readBody(req, Math.min(config.maxSourceBytes + 65536, 8 * 1024 * 1024));

      if (typeof body.source !== 'string' || body.source.length === 0) {
        return sendJson(res, 400, {error: 'source is required'});
      }

      if (Buffer.byteLength(body.source, 'latin1') > config.maxSourceBytes) {
        return sendJson(res, 413, {error: 'source too large'});
      }

      let keyRecord = null;
      if (config.requireKey) {
        keyRecord = store.getKey(body.key || '');
        const usable = store.keyIsUsable(keyRecord);
        if (!usable.ok) return sendJson(res, 403, {error: usable.reason});
      }

      const language = body.language === 'luau' ? 'luau' : 'lua';
      const result = await build(binary, body.source, language, body.options || {});

      const splitRatio = 0.5 + Math.random() * 0.3;
      let split = Math.floor(result.source.length * splitRatio);
      split = Math.max(1, Math.min(result.source.length - 1, split));

      const head = result.source.slice(0, split);
      const tail = result.source.slice(split);
      const headChecksum = checksum(head);

      const chunkCount = Math.min(config.chunkCount, Math.max(1, tail.length));
      const chunkSize = Math.ceil(tail.length / chunkCount);
      const chunks = [];

      for (let i = 0; i < chunkCount; i++) {
        chunks.push(tail.slice(i * chunkSize, Math.min(tail.length, (i + 1) * chunkSize)));
      }

      const id = crypto.randomBytes(9).toString('hex');
      const stored = await saveChunks(id, chunks);

      const record = {
        id,
        key: keyRecord ? keyRecord.key : null,
        createdAt: new Date().toISOString(),
        enabled: true,
        seed: result.seed,
        watermark: result.watermark,
        totalBytes: result.source.length,
        headBytes: head.length,
        tailBytes: tail.length,
        headChecksum,
        chunkCount,
        servedChunks: 0,
        chunkFetches: 0,
        ...stored
      };

      store.createBuild(record);
      if (keyRecord) store.updateKey(keyRecord.key, {buildCount: keyRecord.buildCount + 1});

      return sendJson(res, 200, {
        buildId: id,
        seed: result.seed,
        watermark: result.watermark,
        headChecksum,
        chunkCount,
        powBits: config.powBits,
        sizes: {total: result.source.length, head: head.length, tail: tail.length},
        loader: buildLoader({
          head,
          buildId: id,
          baseUrl: origin(req),
          initialToken: chunkToken(secret, id, 0),
          powBits: config.powBits
        })
      });
    }

    // ---- payload chunks (used by the loader at runtime) ----
    if (req.method === 'GET' && parts[0] === 'api' && parts[1] === 'payload' && parts[2]) {
      const record = store.getBuild(parts[2]);

      if (!record) return sendJson(res, 404, {error: 'unknown build'});
      if (!record.enabled) return sendJson(res, 403, {error: 'build disabled'});

      if (record.key) {
        const usable = store.keyIsActive(store.getKey(record.key));
        if (!usable.ok) return sendJson(res, 403, {error: usable.reason});
      }

      if (record.headChecksum != null &&
          String(record.headChecksum) !== url.searchParams.get('h')) {
        return sendJson(res, 403, {error: 'head checksum mismatch'});
      }

      const token = url.searchParams.get('token') || '';
      const nonce = url.searchParams.get('n') || '0';

      if (!validPow(token, nonce, config.powBits)) {
        return sendJson(res, 403, {error: 'invalid proof of work'});
      }

      let index = -1;
      for (let i = 0; i < record.chunkCount; i++) {
        if (token === chunkToken(secret, record.id, i)) {
          index = i;
          break;
        }
      }

      if (index < 0) return sendJson(res, 403, {error: 'invalid chunk token'});

      const served = record.servedChunks || 0;
      const fetches = record.chunkFetches || 0;

      if (index < served) return sendJson(res, 403, {error: 'chunk already consumed'});
      if (index > served + 1) return sendJson(res, 403, {error: 'chunks must be fetched in order'});

      if (index === served) {
        if (fetches + 1 > config.chunkReplays) {
          return sendJson(res, 403, {error: 'chunk replay limit reached'});
        }
        store.updateBuild(record.id, {chunkFetches: fetches + 1});
      } else {
        if (fetches === 0) {
          return sendJson(res, 403, {error: 'previous chunk not fetched'});
        }
        store.updateBuild(record.id, {servedChunks: index, chunkFetches: 1});
      }

      const chunk = await loadChunk(record, index);
      const done = index === record.chunkCount - 1;
      const nextToken = done ? '' : chunkToken(secret, record.id, index + 1);

      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'cache-control': 'no-store'
      });
      res.write(Buffer.from(nextToken + '\n' + (done ? '1' : '0') + '\n', 'latin1'));
      return res.end(Buffer.from(chunk, 'latin1'));
    }

    // ---- admin API ----
    if (parts[0] === 'api' && (parts[1] === 'keys' || parts[1] === 'builds')) {
      if (!isAdmin(req, url)) {
        return sendJson(res, 401, {error: 'admin token required'});
      }

      if (parts[1] === 'keys') {
        if (req.method === 'GET' && parts.length === 2) {
          return sendJson(res, 200, {keys: store.listKeys()});
        }

        if (req.method === 'POST' && parts.length === 2) {
          const body = await readBody(req, 65536);
          const expiresAt = body.expiresAt ||
            (config.defaultKeyDays > 0
              ? new Date(Date.now() + config.defaultKeyDays * 86400000).toISOString()
              : null);

          return sendJson(res, 201, {
            key: store.createKey({
              name: body.name,
              maxBuilds: body.maxBuilds == null ? config.maxBuildsPerKey : Number(body.maxBuilds),
              expiresAt
            })
          });
        }

        if (parts[2] && req.method === 'PATCH') {
          const body = await readBody(req, 65536);
          const record = store.updateKey(parts[2], body);
          return record ? sendJson(res, 200, {key: record}) : sendJson(res, 404, {error: 'not found'});
        }

        if (parts[2] && req.method === 'DELETE') {
          const key = parts[2];
          const builds = store.listBuilds().filter(b => b.key === key);
          for (const b of builds) {
            await removePayload(b);
            store.deleteBuild(b.id);
          }
          return store.deleteKey(key)
            ? sendJson(res, 200, {deleted: true})
            : sendJson(res, 404, {error: 'not found'});
        }
      }

      if (parts[1] === 'builds') {
        if (req.method === 'GET' && parts.length === 2) {
          return sendJson(res, 200, {builds: store.listBuilds().map(publicBuild)});
        }

        if (parts[2] && req.method === 'POST' && parts[3] === 'disable') {
          const record = store.updateBuild(parts[2], {enabled: false});
          return record
            ? sendJson(res, 200, {build: publicBuild(record)})
            : sendJson(res, 404, {error: 'not found'});
        }

        if (parts[2] && req.method === 'POST' && parts[3] === 'enable') {
          const record = store.updateBuild(parts[2], {enabled: true});
          return record
            ? sendJson(res, 200, {build: publicBuild(record)})
            : sendJson(res, 404, {error: 'not found'});
        }

        if (parts[2] && req.method === 'POST' && parts[3] === 'reset') {
          const record = store.updateBuild(parts[2], {servedChunks: 0, chunkFetches: 0});
          return record
            ? sendJson(res, 200, {build: publicBuild(record)})
            : sendJson(res, 404, {error: 'not found'});
        }

        if (parts[2] && req.method === 'DELETE') {
          const record = store.getBuild(parts[2]);
          if (!record) return sendJson(res, 404, {error: 'not found'});
          await removePayload(record);
          store.deleteBuild(parts[2]);
          return sendJson(res, 200, {deleted: true});
        }
      }
    }

    sendJson(res, 404, {error: 'not found'});
  }

  return http.createServer((req, res) => {
    handle(req, res).catch(error => {
      console.error('[server]', error);
      if (!res.headersSent) {
        sendJson(res, 500, {error: error.message});
      } else {
        res.end();
      }
    });
  });
}

module.exports = {createServer};
