'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {spawn} = require('child_process');
const config = require('./config');

function randomSeed() {
  // Mixed-case/digit/punctuation seed; IronBrew3 hashes any string to 64 bits.
  return crypto.randomBytes(12).toString('base64url');
}

function randomWatermark() {
  return 'ibr-' + crypto.randomBytes(6).toString('hex');
}

/**
 * Runs the IronBrew3 CLI on a source buffer. Every build gets its own random
 * seed unless the caller pins one, so the VM layout differs per request.
 */
function build(binary, source, language, options = {}) {
  return new Promise((resolve, reject) => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ironbrser-'));
    const extension = language === 'luau' ? '.luau' : '.lua';
    const input = path.join(work, 'input' + extension);
    const output = path.join(work, 'out.lua');

    fs.writeFileSync(input, source, 'latin1');

    const seed = options.seed != null ? options.seed : randomSeed();
    const watermark = options.watermark || randomWatermark();

    const args = [input, '-o', output, '--quiet', '--seed', String(seed), '--watermark', watermark];

    if (language === 'luau') args.push('--luau');
    if (options.luauOpt != null) args.push('--luau-opt', String(options.luauOpt));
    if (options.vmLayers) args.push('--vm-layers', String(options.vmLayers));
    if (options.integrityCheckpoints) args.push('--integrity-checkpoints', String(options.integrityCheckpoints));

    if (options.controlFlow === false) args.push('--no-control-flow');
    if (options.experimentalCf) args.push('--experimental-cf');
    if (options.mutate === false) args.push('--no-mutate');
    if (options.superOperators === false) args.push('--no-super-operators');
    if (options.encryptStrings === false) args.push('--no-encrypt-strings');
    if (options.encryptImportant === false) args.push('--no-encrypt-important');
    if (options.integrity === false) args.push('--no-integrity');
    if (options.antiHook === false) args.push('--no-anti-hook');
    if (options.antiSetfenv === false) args.push('--no-anti-setfenv');
    if (options.compress === false) args.push('--no-compress');
    if (options.compressOutput) args.push('--compress-output');

    const child = spawn(binary, args, {cwd: work});
    let stdout = '';
    let stderr = '';
    let finished = false;

    const timer = setTimeout(() => {
      if (!finished) {
        child.kill('SIGKILL');
        reject(new Error(`IronBrew3 timed out after ${config.buildTimeoutMs} ms`));
      }
    }, config.buildTimeoutMs);

    child.stdout.on('data', data => { stdout += data.toString(); });
    child.stderr.on('data', data => { stderr += data.toString(); });

    child.on('error', error => {
      finished = true;
      clearTimeout(timer);
      reject(error);
    });

    child.on('close', code => {
      finished = true;
      clearTimeout(timer);

      if (code !== 0 || !fs.existsSync(output)) {
        reject(new Error(`IronBrew3 exited with ${code}:\n${stderr || stdout}`));
        return;
      }

      const result = fs.readFileSync(output, 'latin1');
      fs.rmSync(work, {recursive: true, force: true});

      resolve({source: result, seed, watermark, log: stdout + stderr});
    });
  });
}

module.exports = {build, randomSeed, randomWatermark};
