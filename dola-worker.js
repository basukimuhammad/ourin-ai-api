'use strict';

// Each API conversation runs this adapter in an isolated child process.
// That keeps Dola's file-backed session state separate between API clients.
const fs = require('fs');
const path = require('path');

async function main(job) {
  const sessionPath = process.env.DOLA_SESSION_PATH;
  if (!sessionPath) throw new Error('DOLA_SESSION_PATH is not configured');
  fs.mkdirSync(path.dirname(sessionPath), { recursive: true, mode: 0o700 });

  const dola = require('./dola');
  if (job.action === 'new') {
    dola.startNewConversation();
    return { reset: true };
  }

  // Dola's original adapter writes live SSE text chunks to stdout when stream=true.
  // Forward only those chunks over IPC; never mix them with protocol output.
  process.stdout.write = (chunk, encoding, callback) => {
    if (process.send) process.send({ type: 'chunk', data: Buffer.isBuffer(chunk) ? chunk.toString() : String(chunk) });
    if (typeof encoding === 'function') encoding();
    else if (typeof callback === 'function') callback();
    return true;
  };

  if (job.newConversation) dola.startNewConversation();
  return await dola.sendPrompt(job.prompt, {
    stream: Boolean(job.stream),
    timeout: Number(job.timeout) || 180000,
    autoReset: job.autoReset !== false
  });
}

process.on('message', async (job) => {
  try {
    const result = await main(job || {});
    if (process.send) process.send({ type: 'result', data: result }, () => process.exit(0));
    else process.exit(0);
  } catch (error) {
    const payload = {
      message: error && error.message ? error.message : 'Dola worker failed',
      code: error && error.code !== undefined ? error.code : null,
      partial: Boolean(error && error.partial)
    };
    if (process.send) process.send({ type: 'error', data: payload }, () => process.exit(1));
    else process.exit(1);
  }
});
