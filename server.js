'use strict';

require('dotenv').config();

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const helmet = require('helmet');
const multer = require('multer');
const rateLimit = require('express-rate-limit');

const deepseek = require('./deepseek');
const { runDola } = require('./src/dola-client');
const store = require('./src/store');

const app = express();
const HOST = process.env.HOST || '0.0.0.0';
const PORT = Number(process.env.PORT) || 3000;
const REQUEST_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS) || 180000;
const UPLOAD_LIMIT_MB = Math.max(1, Number(process.env.UPLOAD_LIMIT_MB) || 20);
const API_KEYS = (process.env.API_KEYS || process.env.API_KEY || '')
  .split(',').map((key) => key.trim()).filter(Boolean);
const ALLOWED_ORIGINS = (process.env.CORS_ORIGINS || '').split(',').map((x) => x.trim()).filter(Boolean);
const DEFAULT_PROVIDER = ['deepseek', 'dola'].includes((process.env.AUTO_DEFAULT_PROVIDER || 'deepseek').toLowerCase())
  ? (process.env.AUTO_DEFAULT_PROVIDER || 'deepseek').toLowerCase() : 'deepseek';

if (!API_KEYS.length || API_KEYS.some((key) => key.length < 32 || /replace-this|change-me|your-api-key|example/i.test(key))) {
  console.error('[OURIN API] API_KEYS harus diisi dengan secret acak minimal 32 karakter (disarankan 64 karakter hex).');
  process.exit(1);
}

app.disable('x-powered-by');
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
if (ALLOWED_ORIGINS.length) {
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && ALLOWED_ORIGINS.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-API-Key');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    }
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });
}
app.use(express.json({ limit: '2mb' }));

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function auth(req, res, next) {
  const authorization = String(req.headers.authorization || '');
  const bearer = authorization.match(/^Bearer\s+(.+)$/i)?.[1];
  const supplied = String(req.headers['x-api-key'] || bearer || '');
  if (!supplied) return res.status(401).json({ ok: false, error: 'API key diperlukan.' });

  const suppliedHash = Buffer.from(sha256(supplied), 'hex');
  const valid = API_KEYS.some((key) => crypto.timingSafeEqual(suppliedHash, Buffer.from(sha256(key), 'hex')));
  if (!valid) return res.status(401).json({ ok: false, error: 'API key tidak valid.' });

  // A one-way tenant identifier partitions persistent sessions by API key.
  req.tenantId = sha256(`ourin-tenant:${supplied}`);
  next();
}

const limiter = rateLimit({
  windowMs: Number(process.env.RATE_LIMIT_WINDOW_MS) || 60000,
  limit: Number(process.env.RATE_LIMIT_MAX) || 60,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: (req) => req.tenantId,
  message: { ok: false, error: 'Terlalu banyak request. Coba lagi beberapa saat.' }
});

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'OURIN AI API',
    status: 'ready',
    providers: {
      deepseek: Boolean(deepseek.readToken()),
      dola: true
    },
    timestamp: new Date().toISOString()
  });
});

app.use('/api', auth, limiter);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: UPLOAD_LIMIT_MB * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    // Block HTML and executable uploads; allow common document and image formats.
    const ext = path.extname(file.originalname || '').toLowerCase();
    const allowed = new Set([
      '.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.pdf', '.txt', '.md',
      '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.csv', '.json', '.js',
      '.ts', '.py', '.java', '.c', '.cpp', '.html', '.css', '.xml', '.yaml', '.yml'
    ]);
    if (!allowed.has(ext)) { const err = new Error(`Jenis file ${ext || '(tanpa ekstensi)'} tidak diizinkan.`); err.status = 415; return cb(err); }
    cb(null, true);
  }
});

function toBool(value) {
  if (value === true || value === 1) return true;
  return ['true', '1', 'yes', 'on'].includes(String(value ?? '').trim().toLowerCase());
}

function getPrompt(body) {
  const prompt = typeof body?.message === 'string' ? body.message : body?.prompt;
  if (typeof prompt !== 'string' || !prompt.trim()) {
    const err = new Error('Field "message" wajib diisi.');
    err.status = 400;
    throw err;
  }
  if (prompt.length > 50000) {
    const err = new Error('Pesan terlalu panjang (maksimum 50.000 karakter).');
    err.status = 413;
    throw err;
  }
  return prompt.trim();
}

function getSessionId(value) {
  if (value === undefined || value === null || value === '') return crypto.randomUUID();
  const id = String(value);
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) {
    const err = new Error('sessionId hanya boleh berisi huruf, angka, "_" atau "-" (maksimum 80 karakter).');
    err.status = 400;
    throw err;
  }
  return id;
}

function normalizeProvider(value) {
  const provider = String(value || 'auto').toLowerCase();
  if (provider === 'nova') return 'dola';
  if (['auto', 'ourin', 'deepseek', 'dola'].includes(provider)) return provider;
  const err = new Error('Model tidak dikenal. Gunakan auto, ourin, deepseek, atau dola.');
  err.status = 400;
  throw err;
}

function sendSseHeaders(res) {
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof res.flushHeaders === 'function') res.flushHeaders();
}

function sseEvent(res, event, data) {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

async function deepseekChat({ tenantId, sessionId, prompt, options = {}, file, forceNew = false }) {
  const token = deepseek.readToken();
  if (!token) {
    const err = new Error('DS_TOKEN belum diatur. Isi DS_TOKEN di file .env.');
    err.status = 503;
    throw err;
  }

  let state = store.get(tenantId, sessionId, 'deepseek');
  if (forceNew) {
    store.remove(tenantId, sessionId, 'deepseek');
    state = null;
  }
  if (!state?.deepseekSessionId) {
    const created = await deepseek.createSession(token);
    state = { deepseekSessionId: created, parentMessageId: null };
  }

  let result;
  if (file) {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ourin-upload-'));
    const safeName = `${crypto.randomUUID()}${path.extname(file.originalname || '').toLowerCase()}`;
    const filePath = path.join(tempDir, safeName);
    try {
      fs.writeFileSync(filePath, file.buffer, { mode: 0o600 });
      const isImage = String(file.mimetype || '').startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp)$/i.test(file.originalname || '');
      const fn = isImage ? deepseek.chatWithImage : deepseek.chatWithFile;
      result = await fn(token, filePath, prompt, state.deepseekSessionId, state.parentMessageId, {
        thinking: toBool(options.thinking),
        search: toBool(options.search)
      });
    } finally {
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
    }
  } else {
    result = await deepseek.chat(token, prompt, state.deepseekSessionId, state.parentMessageId, {
      thinking: toBool(options.thinking),
      search: toBool(options.search)
    });
  }

  store.set(tenantId, sessionId, 'deepseek', {
    deepseekSessionId: state.deepseekSessionId,
    parentMessageId: result.message_id || state.parentMessageId || null
  });

  return {
    ok: true,
    provider: 'deepseek',
    model: 'deepseek',
    sessionId,
    reply: result.reply,
    thinking: result.thinking || '',
    search_results: result.search_results || [],
    messageId: result.message_id || null
  };
}

async function dolaChat({ tenantId, sessionId, prompt, stream = false, newConversation = false, onChunk }) {
  const result = await runDola({
    tenantId,
    sessionId,
    prompt,
    stream,
    newConversation,
    timeout: REQUEST_TIMEOUT_MS,
    onChunk
  });
  return {
    ok: true,
    provider: 'dola',
    model: 'dola',
    sessionId,
    reply: result.text,
    conversationId: result.conversation_id || null,
    messageId: result.message_id || null,
    replies: result.replies
  };
}

function needsDeepSeek(options, file) {
  return Boolean(file || toBool(options.thinking) || toBool(options.search));
}

async function handleChat({ req, res, fixedProvider, file = null }) {
  const body = req.body || {};
  const prompt = getPrompt(body);
  const sessionId = getSessionId(body.sessionId);
  const requested = fixedProvider || normalizeProvider(body.model);
  const options = body.options && typeof body.options === 'object' ? body.options : body;
  const streaming = toBool(options.stream);

  let provider = requested;
  const automatic = requested === 'auto' || requested === 'ourin';
  const requiresDeepSeek = needsDeepSeek(options, file);

  if (automatic) {
    provider = requiresDeepSeek ? 'deepseek' : DEFAULT_PROVIDER;
  } else if (requiresDeepSeek && provider === 'dola') {
    return res.status(400).json({
      ok: false,
      error: 'Fitur ini memerlukan DeepSeek pada adapter yang tersedia. Dola saat ini mendukung chat teks.'
    });
  }

  const runProvider = async (selectedProvider, fallbackFrom = null) => {
    if (selectedProvider === 'deepseek') {
      const result = await deepseekChat({
        tenantId: req.tenantId,
        sessionId,
        prompt,
        options,
        file,
        forceNew: toBool(body.newSession)
      });
      if (fallbackFrom) result.fallbackFrom = fallbackFrom;
      if (streaming) {
        if (!res.headersSent) sendSseHeaders(res);
        sseEvent(res, 'meta', { provider: 'deepseek', sessionId, streaming: 'completed-response', fallbackFrom });
        if (result.reply) sseEvent(res, 'delta', { text: result.reply });
        sseEvent(res, 'done', result);
      } else {
        res.json(result);
      }
      return;
    }

    const result = await dolaChat({
      tenantId: req.tenantId,
      sessionId,
      prompt,
      stream: streaming,
      newConversation: toBool(body.newSession),
      onChunk: (chunk) => {
        if (streaming) {
          if (!res.headersSent) sendSseHeaders(res);
          sseEvent(res, 'delta', { text: chunk });
        }
      }
    });
    if (fallbackFrom) result.fallbackFrom = fallbackFrom;
    if (streaming) {
      if (!res.headersSent) sendSseHeaders(res);
      sseEvent(res, 'done', result);
    }
    else res.json(result);
  };

  try {
    await runProvider(provider);
  } catch (primaryError) {
    const canFallback = automatic && !requiresDeepSeek && !file && !res.headersSent && !res.writableEnded;
    if (!canFallback) throw primaryError;
    const fallback = provider === 'deepseek' ? 'dola' : 'deepseek';
    try {
      res.setHeader('X-OURIN-Fallback-From', provider);
      await runProvider(fallback, provider);
    } catch (fallbackError) {
      fallbackError.message = `Provider utama (${provider}) gagal: ${primaryError.message}. Fallback (${fallback}) juga gagal: ${fallbackError.message}`;
      throw fallbackError;
    }
  }

  if (streaming && !res.writableEnded) res.end();
}

app.get('/api/models', (_req, res) => {
  res.json({
    ok: true,
    defaultModel: 'auto',
    models: [
      { id: 'auto', name: 'OURIN Auto Router', description: 'Memilih provider sesuai kemampuan dan fallback jika provider utama gagal.', providers: ['deepseek', 'dola'] },
      { id: 'ourin', name: 'OURIN AI Core', description: 'Alias adaptive router OURIN.', providers: ['deepseek', 'dola'] },
      { id: 'deepseek', name: 'DeepSeek', capabilities: ['chat', 'thinking', 'web_search', 'image', 'file', 'conversation'] },
      { id: 'dola', name: 'Dola / Nova', aliases: ['nova'], capabilities: ['chat', 'conversation', 'live_sse'] }
    ]
  });
});

const sessionQueues = new Map();
function enqueueChat(args) {
  const { req, res, next } = args;
  const suppliedId = req.body?.sessionId;
  const normalizedId = suppliedId === undefined || suppliedId === null ? '' : String(suppliedId);
  const lockId = /^[A-Za-z0-9_-]{1,80}$/.test(normalizedId) ? normalizedId : crypto.randomUUID();
  const key = `${req.tenantId}:${lockId}`;
  const previous = sessionQueues.get(key) || Promise.resolve();
  const current = previous.catch(() => {}).then(() => handleChat(args));
  sessionQueues.set(key, current);
  current.catch(next).finally(() => {
    if (sessionQueues.get(key) === current) sessionQueues.delete(key);
  });
}

app.post('/api/chat', (req, res, next) => enqueueChat({ req, res, next }));
app.post('/api/ourin/chat', (req, res, next) => enqueueChat({ req, res, next, fixedProvider: 'ourin' }));
app.post('/api/deepseek/chat', (req, res, next) => enqueueChat({ req, res, next, fixedProvider: 'deepseek' }));
app.post('/api/dola/chat', (req, res, next) => enqueueChat({ req, res, next, fixedProvider: 'dola' }));

app.post('/api/chat/file', upload.single('file'), (req, res, next) => {
  if (!req.file) return res.status(400).json({ ok: false, error: 'Lampirkan file dengan field multipart bernama "file".' });
  enqueueChat({ req, res, next, fixedProvider: 'deepseek', file: req.file });
});
app.post('/api/deepseek/image', upload.single('file'), (req, res, next) => {
  if (!req.file) return res.status(400).json({ ok: false, error: 'Lampirkan gambar dengan field "file".' });
  enqueueChat({ req, res, next, fixedProvider: 'deepseek', file: req.file });
});
app.post('/api/deepseek/file', upload.single('file'), (req, res, next) => {
  if (!req.file) return res.status(400).json({ ok: false, error: 'Lampirkan dokumen dengan field "file".' });
  enqueueChat({ req, res, next, fixedProvider: 'deepseek', file: req.file });
});

app.post('/api/sessions/new', async (req, res, next) => {
  try {
    const reusedSessionId = Boolean(req.body?.sessionId);
    const sessionId = getSessionId(req.body?.sessionId);
    const provider = normalizeProvider(req.body?.model || 'auto');
    if (reusedSessionId && provider !== 'dola') store.remove(req.tenantId, sessionId, 'deepseek');
    if (reusedSessionId && provider !== 'deepseek') await runDola({ tenantId: req.tenantId, sessionId, action: 'new', timeout: REQUEST_TIMEOUT_MS });
    res.status(201).json({ ok: true, sessionId, model: provider, message: 'Session baru siap digunakan.' });
  } catch (error) { next(error); }
});

app.post('/api/dola/new', async (req, res, next) => {
  try {
    const sessionId = getSessionId(req.body?.sessionId);
    await runDola({ tenantId: req.tenantId, sessionId, action: 'new', timeout: REQUEST_TIMEOUT_MS });
    res.json({ ok: true, provider: 'dola', sessionId, message: 'Percakapan Dola direset.' });
  } catch (error) { next(error); }
});

app.use((error, _req, res, _next) => {
  if (res.headersSent) {
    if (!res.writableEnded) {
      sseEvent(res, 'error', { message: error.message || 'Internal server error' });
      res.end();
    }
    return;
  }
  const status = Number(error.status) || (error.code === 'LIMIT_FILE_SIZE' ? 413 : 500);
  const message = status >= 500 ? (error.message || 'Internal server error') : error.message;
  res.status(status).json({ ok: false, error: message });
});

app.listen(PORT, HOST, () => {
  console.log(`[OURIN API] Listening on http://${HOST}:${PORT}`);
  console.log(`[OURIN API] Default auto provider: ${DEFAULT_PROVIDER}`);
  console.log('[OURIN API] Auth: Bearer API key / X-API-Key');
});
