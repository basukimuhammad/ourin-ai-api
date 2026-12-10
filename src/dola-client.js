'use strict';

const { fork } = require('child_process');
const crypto = require('crypto');
const path = require('path');

const PROJECT_ROOT = path.join(__dirname, '..');
const WORKER_PATH = path.join(PROJECT_ROOT, 'dola-worker.js');
const SESSION_DIR = path.join(PROJECT_ROOT, 'data', 'dola-sessions');

function sessionFile(tenantId, sessionId) {
  const digest = crypto.createHash('sha256').update(`${tenantId}:${sessionId}`).digest('hex');
  return path.join(SESSION_DIR, `${digest}.json`);
}

function runDola({ tenantId, sessionId, prompt, stream = false, newConversation = false, action = 'chat', timeout, onChunk }) {
  return new Promise((resolve, reject) => {
    const sessionPath = sessionFile(tenantId, sessionId);
    const child = fork(WORKER_PATH, [], {
      cwd: PROJECT_ROOT,
      env: { ...process.env, DOLA_SESSION_PATH: sessionPath },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc']
    });

    let settled = false;
    let stderr = '';
    const requestTimeout = Math.max(10000, Number(timeout) || Number(process.env.REQUEST_TIMEOUT_MS) || 180000);
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(reject, new Error(`Dola worker timeout after ${requestTimeout}ms`));
    }, requestTimeout + 5000);

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };

    child.stderr.on('data', (buf) => {
      stderr = (stderr + buf.toString()).slice(-4000);
    });

    child.on('message', (message) => {
      if (!message || typeof message !== 'object') return;
      if (message.type === 'chunk' && stream) {
        // The route supplies this callback after creating its SSE response.
        if (typeof onChunk === 'function') onChunk(message.data);
      } else if (message.type === 'result') {
        finish(resolve, message.data);
      } else if (message.type === 'error') {
        const error = new Error(message.data?.message || 'Dola request failed');
        error.code = message.data?.code;
        error.partial = message.data?.partial;
        error.stderr = stderr;
        finish(reject, error);
      }
    });

    child.on('error', (error) => finish(reject, error));
    child.on('exit', (code, signal) => {
      if (!settled) {
        const detail = stderr.trim();
        finish(reject, new Error(`Dola worker exited unexpectedly (${signal || code})${detail ? `: ${detail}` : ''}`));
      }
    });

    child.send({ action, prompt, stream, newConversation, timeout: requestTimeout });
  });
}

module.exports = { runDola };
