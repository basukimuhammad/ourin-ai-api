'use strict';

const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const STORE_PATH = path.join(DATA_DIR, 'sessions.json');
fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });

let state = { sessions: {} };
try {
  const parsed = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
  if (parsed && typeof parsed === 'object' && parsed.sessions && typeof parsed.sessions === 'object') state = parsed;
} catch {}

function compoundKey(tenantId, sessionId, provider) {
  return `${tenantId}:${provider}:${sessionId}`;
}

function get(tenantId, sessionId, provider) {
  return state.sessions[compoundKey(tenantId, sessionId, provider)] || null;
}

function set(tenantId, sessionId, provider, value) {
  const key = compoundKey(tenantId, sessionId, provider);
  state.sessions[key] = { ...value, updatedAt: Date.now() };
  persist();
  return state.sessions[key];
}

function remove(tenantId, sessionId, provider) {
  delete state.sessions[compoundKey(tenantId, sessionId, provider)];
  persist();
}

function persist() {
  const tmp = `${STORE_PATH}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, STORE_PATH);
  try { fs.chmodSync(STORE_PATH, 0o600); } catch {}
}

module.exports = { get, set, remove };
