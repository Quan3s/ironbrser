'use strict';

const {test, before, after} = require('node:test');
const assert = require('node:assert');
const {execFileSync, execFile} = require('child_process');
const {promisify} = require('util');
const fs = require('fs');
const os = require('os');
const path = require('path');

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ironbrser-test-'));
process.env.DATA_DIR = work;
process.env.ADMIN_TOKEN = 'test-admin';
process.env.REQUIRE_KEY = 'true';
process.env.PAYLOAD_STORAGE = 'local';
process.env.PAYLOAD_SECRET = 'test-secret';
process.env.CHUNK_COUNT = '2';
process.env.CHUNK_REPLAYS = '2';
process.env.POW_BITS = '0';

const fakeBinary = path.join(work, 'fake-ib3.sh');
fs.writeFileSync(fakeBinary, `#!/bin/sh
in=""
out=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    --*) shift ;;
    *) if [ -z "$in" ]; then in="$1"; fi; shift ;;
  esac
done
{ echo "-- fake obfuscator"; cat "$in"; } > "$out"
`, {mode: 0o755});

const {createServer} = require('../src/server');
const {Store} = require('../src/store');
const {checksum, validPow} = require('../src/checksum');
const {getSecret, encrypt, decrypt, chunkToken} = require('../src/crypto');

let server;
let base;
let store;

function hasCommand(command) {
  try {
    execFileSync('sh', ['-c', `command -v ${command}`], {stdio: 'ignore'});
    return true;
  } catch {
    return false;
  }
}

async function api(pathname, options = {}) {
  const response = await fetch(base + pathname, {
    ...options,
    headers: {'content-type': 'application/json', ...(options.headers || {})}
  });
  const text = await response.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return {status: response.status, body, text};
}

function parseChunk(text) {
  const match = text.match(/^([^\n]*)\n([01])\n([\s\S]*)$/);
  return match ? {nextToken: match[1], done: match[2], chunk: match[3]} : null;
}

before(async () => {
  store = new Store(process.env.DATA_DIR);
  server = createServer({binary: fakeBinary});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.close();
  store.close();
});

test('health endpoint', async () => {
  const result = await api('/health');
  assert.equal(result.status, 200);
  assert.equal(result.body.ok, true);
});

test('admin endpoints reject missing token', async () => {
  const result = await api('/api/keys');
  assert.equal(result.status, 401);
});

test('payload encryption round-trip', () => {
  const secret = getSecret(process.env.DATA_DIR);
  const encrypted = encrypt(secret, 'build-1', 'print("secret")');
  assert.notEqual(encrypted, 'print("secret")');
  assert.equal(decrypt(secret, 'build-1', encrypted), 'print("secret")');
  assert.throws(() => decrypt(secret, 'build-2', encrypted));
});

test('checksum and proof of work', () => {
  assert.equal(validPow('token', '0', 0), true);

  let nonce = 0;
  while (!validPow('token', String(nonce), 5)) nonce++;
  assert.equal(validPow('token', String(nonce), 5), true);
  assert.equal(validPow('token', String(nonce + 1), 5), false);
});

test('lua checksum matches the server implementation', t => {
  if (!hasCommand('lua5.1')) return t.skip('lua5.1 not installed');

  const code = 'local a,b=1,0 local s="hello" for i=1,#s do a=(a+string.byte(s,i))%65521 b=(b+a)%65521 end print(b*65536+a)';
  const output = execFileSync('lua5.1', ['-e', code]).toString().trim();
  assert.equal(output, String(checksum('hello')));
});

test('build, chunk chain, replay limits and kill switch', async () => {
  const keyResult = await api('/api/keys', {
    method: 'POST',
    headers: {'x-admin-token': 'test-admin'},
    body: JSON.stringify({name: 'test', maxBuilds: 5})
  });
  assert.equal(keyResult.status, 201);
  const key = keyResult.body.key.key;

  const buildResult = await api('/api/build', {
    method: 'POST',
    body: JSON.stringify({key, language: 'lua', source: "print('ok')\n", options: {}})
  });
  assert.equal(buildResult.status, 200);

  const {buildId, headChecksum, loader, chunkCount} = buildResult.body;
  assert.ok(buildId && headChecksum && loader.includes('checksum'));
  assert.equal(chunkCount, 2);

  const secret = getSecret(process.env.DATA_DIR);
  const token0 = chunkToken(secret, buildId, 0);
  const token1 = chunkToken(secret, buildId, 1);
  const fetchChunk = (token, h, nonce = '0') =>
    api(`/api/payload/${buildId}?token=${encodeURIComponent(token)}&h=${h}&n=${nonce}`);

  const badToken = await fetchChunk('nope', headChecksum);
  assert.equal(badToken.status, 403);

  const badChecksum = await fetchChunk(token0, '1');
  assert.equal(badChecksum.status, 403);

  const badOrder = await fetchChunk(token1, headChecksum);
  assert.equal(badOrder.status, 403);

  const first = await fetchChunk(token0, headChecksum);
  assert.equal(first.status, 200);
  const parsedFirst = parseChunk(first.text);
  assert.ok(parsedFirst);
  assert.equal(parsedFirst.done, '0');
  assert.equal(parsedFirst.nextToken, token1);

  const replay = await fetchChunk(token0, headChecksum);
  assert.equal(replay.status, 200);

  const replayLimit = await fetchChunk(token0, headChecksum);
  assert.equal(replayLimit.status, 403);

  const second = await fetchChunk(token1, headChecksum);
  assert.equal(second.status, 200);
  const parsedSecond = parseChunk(second.text);
  assert.ok(parsedSecond);
  assert.equal(parsedSecond.done, '1');

  const consumed = await fetchChunk(token0, headChecksum);
  assert.equal(consumed.status, 403);

  const disabled = await api(`/api/builds/${buildId}/disable`, {
    method: 'POST',
    headers: {'x-admin-token': 'test-admin'}
  });
  assert.equal(disabled.status, 200);

  const afterKill = await fetchChunk(token1, headChecksum);
  assert.equal(afterKill.status, 403);
});

test('build rejects an unknown key', async () => {
  const result = await api('/api/build', {
    method: 'POST',
    body: JSON.stringify({key: 'ib3_missing', source: 'print(1)'})
  });
  assert.equal(result.status, 403);
});

test('loader runs end-to-end with the server', async t => {
  if (!hasCommand('lua5.1') || !hasCommand('curl')) return t.skip('lua5.1/curl not installed');

  const keyResult = await api('/api/keys', {
    method: 'POST',
    headers: {'x-admin-token': 'test-admin'},
    body: JSON.stringify({name: 'integration', maxBuilds: 1})
  });
  const key = keyResult.body.key.key;

  const buildResult = await api('/api/build', {
    method: 'POST',
    body: JSON.stringify({key, language: 'lua', source: "print('integration-ok')\n"})
  });
  assert.equal(buildResult.status, 200);

  const loaderPath = path.join(work, 'loader.lua');
  fs.writeFileSync(loaderPath, buildResult.body.loader);

  const harness = `
request = function(url)
  local f = io.popen('curl -s "' .. url .. '"')
  local body = f:read('*a')
  f:close()
  return body
end
assert(loadfile(${JSON.stringify(loaderPath)}))()
`;

  const output = await promisify(execFile)('lua5.1', ['-e', harness], {timeout: 30000});
  assert.match(output.stdout, /integration-ok/);
});
