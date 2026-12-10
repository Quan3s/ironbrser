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
    tailBytes: record.tailBytes
  };
}

function createServer({binary}) {
  const store = new Store(config.dataDir);
  const payloadDir = path.join(config.dataDir, 'payloads');
  fs.mkdirSync(payloadDir, {recursive: true});

  async function savePayload(id, content) {
    if (config.payloadStorage === 'gist') {
      const gist = await createPayloadGist(id, content);
      return {storage: 'gist', gistId: gist.gistId, gistFile: gist.filename};
    }

    const file = path.join(payloadDir, id + '.lua');
    fs.writeFileSync(file, content, 'latin1');
    return {storage: 'local', file};
  }

  async function loadPayload(record) {
    if (record.storage === 'gist') {
      return readPayloadGist(record.gistId, record.gistFile);
    }

    return fs.readFileSync(record.file, 'latin1');
  }

  async function removePayload(record) {
    if (!record) return;

    if (record.storage === 'gist' && record.gistId) {
      try {
        await deletePayloadGist(record.gistId);
      } catch (error) {
        console.error('[gist] delete failed:', error.message);
      }
    } else if (record.file && fs.existsSync(record.file)) {
      fs.unlinkSync(record.file);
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

      const id = crypto.randomBytes(9).toString('hex');
      const accessToken = crypto.randomBytes(18).toString('base64url');
      const stored = await savePayload(id, tail);

      const record = {
        id,
        key: keyRecord ? keyRecord.key : null,
        accessToken,
        createdAt: new Date().toISOString(),
        enabled: true,
        seed: result.seed,
        watermark: result.watermark,
        totalBytes: result.source.length,
        headBytes: head.length,
        tailBytes: tail.length,
        ...stored
      };

      store.createBuild(record);
      if (keyRecord) store.updateKey(keyRecord.key, {buildCount: keyRecord.buildCount + 1});

      return sendJson(res, 200, {
        buildId: id,
        seed: result.seed,
        watermark: result.watermark,
        sizes: {total: result.source.length, head: head.length, tail: tail.length},
        loader: buildLoader({head, buildId: id, accessToken, baseUrl: origin(req)})
      });
    }

    // ---- payload fetch (used by the loader at runtime) ----
    if (req.method === 'GET' && parts[0] === 'api' && parts[1] === 'payload' && parts[2]) {
      const record = store.getBuild(parts[2]);

      if (!record) return sendJson(res, 404, {error: 'unknown build'});
      if (!record.enabled) return sendJson(res, 403, {error: 'build disabled'});

      if (url.searchParams.get('token') !== record.accessToken) {
        return sendJson(res, 403, {error: 'invalid token'});
      }

      if (record.key) {
        const usable = store.keyIsUsable(store.getKey(record.key));
        if (!usable.ok) return sendJson(res, 403, {error: usable.reason});
      }

      const payload = await loadPayload(record);
      res.writeHead(200, {
        'content-type': 'text/plain; charset=latin1',
        'cache-control': 'no-store'
      });
      return res.end(Buffer.from(payload, 'latin1'));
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

        if (parts[2] && req.method === 'POST' && (parts[3] === 'disable' || parts[3] === 'enable')) {
          const record = store.updateBuild(parts[2], {enabled: parts[3] === 'enable'});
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
