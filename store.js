'use strict';
// store.js — read/write sessions.json. Swap for Postgres later; keep this
// interface (get / put / update / list) and nothing else changes.

const fs = require('fs');
const path = require('path');

const FILE = process.env.SESSIONS_FILE || path.join(__dirname, 'sessions.json');

let cache = null;
let writeChain = Promise.resolve();

function load() {
  if (cache) return cache;
  try {
    const raw = fs.readFileSync(FILE, 'utf8');
    cache = JSON.parse(raw);
    if (!cache || typeof cache !== 'object' || Array.isArray(cache)) cache = {};
  } catch (err) {
    if (err.code !== 'ENOENT') console.error(`[store] could not read ${FILE}: ${err.message} — starting empty`);
    cache = {};
  }
  return cache;
}

// Serialize writes and write atomically (tmp + rename) so a crash mid-write
// never leaves a truncated sessions.json.
function persist() {
  const snapshot = JSON.stringify(load(), null, 2);
  writeChain = writeChain.then(async () => {
    const tmp = `${FILE}.${process.pid}.tmp`;
    await fs.promises.writeFile(tmp, snapshot, 'utf8');
    await fs.promises.rename(tmp, FILE);
  }).catch((err) => {
    console.error(`[store] write failed: ${err.message}`);
  });
  return writeChain;
}

function get(id) {
  const s = load()[id];
  return s ? structuredClone(s) : null;
}

async function put(id, session) {
  load()[id] = structuredClone(session);
  await persist();
  return get(id);
}

/** Shallow-merge patch into an existing session. Returns null if it does not exist. */
async function update(id, patch) {
  const db = load();
  if (!db[id]) return null;
  db[id] = { ...db[id], ...structuredClone(patch), updatedAt: new Date().toISOString() };
  await persist();
  return get(id);
}

function list() {
  return Object.values(load()).map((s) => structuredClone(s));
}

module.exports = { get, put, update, list, FILE };
