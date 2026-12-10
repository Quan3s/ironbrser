'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

/**
 * Tiny JSON-backed store. Good enough for a single Railway instance; swap for
 * Postgres/Redis if you need multiple replicas or durability guarantees.
 */
class Store {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'store.json');
    this.data = {keys: {}, builds: {}};

    fs.mkdirSync(dataDir, {recursive: true});
    if (fs.existsSync(this.file)) {
      this.data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.data.keys ||= {};
      this.data.builds ||= {};
    }
  }

  save() {
    const temporary = this.file + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify(this.data, null, 2));
    fs.renameSync(temporary, this.file);
  }

  createKey({name, maxBuilds, expiresAt} = {}) {
    const key = 'ib3_' + crypto.randomBytes(18).toString('base64url');
    const record = {
      key,
      name: name || 'unnamed',
      createdAt: new Date().toISOString(),
      expiresAt: expiresAt || null,
      maxBuilds: Number.isFinite(maxBuilds) ? maxBuilds : null,
      buildCount: 0,
      enabled: true
    };

    this.data.keys[key] = record;
    this.save();
    return record;
  }

  getKey(key) {
    return this.data.keys[key] || null;
  }

  listKeys() {
    return Object.values(this.data.keys);
  }

  updateKey(key, patch) {
    const record = this.data.keys[key];
    if (!record) return null;
    Object.assign(record, patch);
    this.save();
    return record;
  }

  deleteKey(key) {
    if (!this.data.keys[key]) return false;
    delete this.data.keys[key];
    this.save();
    return true;
  }

  keyIsUsable(record) {
    if (!record || !record.enabled) return {ok: false, reason: 'license key disabled'};
    if (record.expiresAt && Date.parse(record.expiresAt) < Date.now()) return {ok: false, reason: 'license key expired'};
    if (record.maxBuilds != null && record.buildCount >= record.maxBuilds) return {ok: false, reason: 'license key build limit reached'};
    return {ok: true};
  }

  createBuild(record) {
    this.data.builds[record.id] = record;
    this.save();
    return record;
  }

  getBuild(id) {
    return this.data.builds[id] || null;
  }

  listBuilds() {
    return Object.values(this.data.builds);
  }

  updateBuild(id, patch) {
    const record = this.data.builds[id];
    if (!record) return null;
    Object.assign(record, patch);
    this.save();
    return record;
  }

  deleteBuild(id) {
    if (!this.data.builds[id]) return false;
    delete this.data.builds[id];
    this.save();
    return true;
  }
}

module.exports = {Store};
