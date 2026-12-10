'use strict';

const fs = require('fs');
const path = require('path');
const config = require('./config');

function rid() {
  switch (process.arch) {
    case 'x64': return 'linux-x64';
    case 'arm64': return 'linux-arm64';
    case 'arm': return 'linux-arm';
    default: return null;
  }
}

function binaryPath() {
  return path.join(config.dataDir, 'bin', 'ib3');
}

/**
 * Returns a usable IronBrew3 executable. If IB3_BINARY is set it is used
 * as-is; otherwise the matching asset from the latest GitHub release is
 * downloaded once and cached under DATA_DIR/bin.
 */
async function ensureBinary({force = false} = {}) {
  if (config.ib3Binary && fs.existsSync(config.ib3Binary)) {
    return config.ib3Binary;
  }

  const destination = binaryPath();
  if (!force && fs.existsSync(destination)) {
    return destination;
  }

  const target = rid();
  if (!target) {
    throw new Error(`No prebuilt IronBrew3 binary for architecture ${process.arch}`);
  }

  let url = config.ib3BinaryUrl;

  if (!url) {
    const response = await fetch(`https://api.github.com/repos/${config.ib3Repo}/releases/latest`, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'ironbrser'
      }
    });

    if (!response.ok) {
      throw new Error(`Cannot query IronBrew3 releases: ${response.status}`);
    }

    const release = await response.json();
    const asset = release.assets.find(a => a.name.includes(target) && !a.name.endsWith('SHA256SUMS'));

    if (!asset) {
      throw new Error(`No IronBrew3 asset for ${target} in ${release.tag_name}`);
    }

    url = asset.browser_download_url;
  }

  console.log(`[binary] downloading ${url}`);

  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Cannot download IronBrew3: ${response.status}`);
  }

  const buffer = Buffer.from(await response.arrayBuffer());
  fs.mkdirSync(path.dirname(destination), {recursive: true});

  const temporary = destination + '.tmp';
  fs.writeFileSync(temporary, buffer);
  fs.renameSync(temporary, destination);
  fs.chmodSync(destination, 0o755);

  console.log(`[binary] saved ${destination} (${buffer.length} bytes)`);
  return destination;
}

module.exports = {ensureBinary, binaryPath, rid};
