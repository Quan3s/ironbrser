'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {DatabaseSync} = require('node:sqlite');

/**
 * SQLite-backed store (node:sqlite, no npm dependencies).
 * A JSON store from older versions is imported automatically.
 */
class Store {
  constructor(dataDir) {
    this.dataDir = dataDir;
    fs.mkdirSync(dataDir, {recursive: true});

    this.db = new DatabaseSync(path.join(dataDir, 'store.sqlite'));
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS keys (
        key TEXT PRIMARY KEY,
        name TEXT,
        createdAt TEXT,
        expiresAt TEXT,
        maxBuilds INTEGER,
        buildCount INTEGER DEFAULT 0,
        enabled INTEGER DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS builds (
        id TEXT PRIMARY KEY,
        key TEXT,
        accessToken TEXT,
        createdAt TEXT,
        enabled INTEGER DEFAULT 1,
        seed INTEGER,
        watermark TEXT,
        totalBytes INTEGER,
        headBytes INTEGER,
        tailBytes INTEGER,
        headChecksum INTEGER,
        storage TEXT,
        gistId TEXT,
        gistFile TEXT,
        file TEXT,
        chunks TEXT,
        chunkCount INTEGER,
        servedChunks INTEGER DEFAULT 0,
        chunkFetches INTEGER DEFAULT 0
      );
    `);

    this.ensureColumn('builds', 'chunks', 'TEXT');
    this.ensureColumn('builds', 'chunkCount', 'INTEGER');
    this.ensureColumn('builds', 'servedChunks', 'INTEGER DEFAULT 0');
    this.ensureColumn('builds', 'chunkFetches', 'INTEGER DEFAULT 0');

    this.migrateJson();
  }

  ensureColumn(table, column, definition) {
    const columns = this.db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name);
    if (!columns.includes(column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  migrateJson() {
    const legacy = path.join(this.dataDir, 'store.json');
    if (!fs.existsSync(legacy)) return;

    const count = this.db.prepare('SELECT COUNT(*) AS n FROM keys').get().n;
    if (count === 0) {
      const data = JSON.parse(fs.readFileSync(legacy, 'utf8'));
      for (const key of Object.values(data.keys || {})) this.insertKey(key);
      for (const build of Object.values(data.builds || {})) this.insertBuild(build);
    }

    fs.renameSync(legacy, legacy + '.migrated');
  }

  keyFromRow(row) {
    return row ? {...row, enabled: row.enabled !== 0} : null;
  }

  buildFromRow(row) {
    return row ? {...row, enabled: row.enabled !== 0} : null;
  }

  createKey({name, maxBuilds, expiresAt} = {}) {
    const record = {
      key: 'ib3_' + crypto.randomBytes(18).toString('base64url'),
      name: name || 'unnamed',
      createdAt: new Date().toISOString(),
      expiresAt: expiresAt || null,
      maxBuilds: maxBuilds == null ? null : Number(maxBuilds),
      buildCount: 0,
      enabled: true
    };

    this.insertKey(record);
    return record;
  }

  insertKey(record) {
    this.db.prepare(`
      INSERT OR REPLACE INTO keys (key, name, createdAt, expiresAt, maxBuilds, buildCount, enabled)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      record.key, record.name || 'unnamed', record.createdAt || new Date().toISOString(),
      record.expiresAt || null, record.maxBuilds ?? null,
      record.buildCount || 0, record.enabled === false ? 0 : 1
    );
  }

  getKey(key) {
    return this.keyFromRow(this.db.prepare('SELECT * FROM keys WHERE key = ?').get(key));
  }

  listKeys() {
    return this.db.prepare('SELECT * FROM keys ORDER BY createdAt').all().map(row => this.keyFromRow(row));
  }

  updateKey(key, patch) {
    const allowed = ['name', 'expiresAt', 'maxBuilds', 'buildCount', 'enabled'];
    return this.update('keys', 'key', key, patch, allowed);
  }

  deleteKey(key) {
    const result = this.db.prepare('DELETE FROM keys WHERE key = ?').run(key);
    return result.changes > 0;
  }

  keyIsActive(record) {
    if (!record || !record.enabled) return {ok: false, reason: 'license key disabled'};
    if (record.expiresAt && Date.parse(record.expiresAt) < Date.now()) return {ok: false, reason: 'license key expired'};
    return {ok: true};
  }

  keyIsUsable(record) {
    const active = this.keyIsActive(record);
    if (!active.ok) return active;
    if (record.maxBuilds != null && record.buildCount >= record.maxBuilds) return {ok: false, reason: 'license key build limit reached'};
    return {ok: true};
  }

  createBuild(record) {
    this.insertBuild(record);
    return record;
  }

  insertBuild(record) {
    this.db.prepare(`
      INSERT OR REPLACE INTO builds
        (id, key, accessToken, createdAt, enabled, seed, watermark, totalBytes, headBytes,
         tailBytes, headChecksum, storage, gistId, gistFile, file, chunks, chunkCount,
         servedChunks, chunkFetches)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      record.id, record.key || null, record.accessToken || null, record.createdAt,
      record.enabled === false ? 0 : 1, record.seed ?? null, record.watermark ?? null,
      record.totalBytes ?? null, record.headBytes ?? null, record.tailBytes ?? null,
      record.headChecksum ?? null, record.storage || 'local', record.gistId || null,
      record.gistFile || null, record.file || null, record.chunks || null,
      record.chunkCount ?? 1, record.servedChunks ?? 0, record.chunkFetches ?? 0
    );
  }

  getBuild(id) {
    return this.buildFromRow(this.db.prepare('SELECT * FROM builds WHERE id = ?').get(id));
  }

  listBuilds() {
    return this.db.prepare('SELECT * FROM builds ORDER BY createdAt DESC').all()
      .map(row => this.buildFromRow(row));
  }

  updateBuild(id, patch) {
    return this.update('builds', 'id', id, patch, ['enabled', 'servedChunks', 'chunkFetches']);
  }

  deleteBuild(id) {
    const result = this.db.prepare('DELETE FROM builds WHERE id = ?').run(id);
    return result.changes > 0;
  }

  update(table, idColumn, id, patch, allowed) {
    const fields = Object.keys(patch).filter(field => allowed.includes(field));
    if (fields.length === 0) return this.rowById(table, idColumn, id);

    const assignments = fields.map(field => `${field} = ?`).join(', ');
    const values = fields.map(field => {
      const value = patch[field];
      if (field === 'enabled') return value ? 1 : 0;
      return value === undefined ? null : value;
    });

    this.db.prepare(`UPDATE ${table} SET ${assignments} WHERE ${idColumn} = ?`).run(...values, id);
    return this.rowById(table, idColumn, id);
  }

  rowById(table, idColumn, id) {
    const row = this.db.prepare(`SELECT * FROM ${table} WHERE ${idColumn} = ?`).get(id);
    return table === 'keys' ? this.keyFromRow(row) : this.buildFromRow(row);
  }

  close() {
    this.db.close();
  }
}

module.exports = {Store};
