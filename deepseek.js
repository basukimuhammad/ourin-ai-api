/*
Deeepseek AI
Base : https://play.google.com/store/apps/details?id=com.deepseek.chat
By : ZenzzXD

CARA PAKAI :

Fitur:
   - Chat biasa dan lanjutan (pakai parent_message_id)
   - Mode berpikir (thinking) dan pencarian web (search)
   - Kirim gambar
   - Kirim file/dokumen
   - Upload file/gambar ke server
   - Buat session chat baru otomatis
   - PoW DeepSeekHashV1 otomatis
   - Parser streaming SSE (reply, thinking, sumber pencarian)
   - Deteksi rate limit dengan pesan jelas
   - Auto baca token dari token.txt

1. Cara ambil token pakai DevTools
   a. Buka https://chat.deepseek.com lalu login.
   b. Tekan F12, buka tab Application (Chrome) atau Storage (Firefox).
   c. Pilih Local Storage -> https://chat.deepseek.com -> cari key userToken
      (bisa juga user_token atau token). Isinya seperti {"value":"xxxx","__version":"0"},
      ambil bagian value saja.
   d. Alternatif lewat Network: buka tab Network, refresh halaman, klik request ke
      /api/v0/... -> Headers -> Request Headers -> copy nilai authorization,
      ambil bagian setelah "Bearer ".
   e. Simpan token ke ./token.txt, satu baris, tanpa tanda kutip.

2. Pasang token
   Taruh di ./token.txt, atau set env DS_TOKEN.
   readToken() membaca berurutan: DS_TOKEN -> ./token.txt.

3. Jalankan tes otomatis
   node deepseek.js

4. Contoh pemakaian
   const ds = require('./deepseek.js')

   const token = ds.readToken()
   const session = await ds.createSession(token)

   let r = await ds.chat(token, 'hai', session)
   console.log(r.reply)

   r = await ds.chat(token, 'lanjut', session, r.message_id)
   console.log(r.reply)

   r = await ds.chat(token, 'berita terbaru', session, null, { thinking: true, search: true })
   console.log(r.reply, r.thinking, r.search_results)

   const img = await ds.chatWithImage(token, '/path/gambar.jpg', 'ini apa?', session)
   console.log(img.reply)

   const doc = await ds.chatWithFile(token, '/path/file.js', 'jelaskan file ini', session)
   console.log(doc.reply)

5. Daftar fungsi
   readToken()
   createSession(token)
   chat(token, prompt, sessionId, parentMessageId, opts)
   uploadFile(token, filePath, opts)
   chatWithImage(token, filePath, prompt, sessionId, parentMessageId, opts)
   chatWithFile(token, filePath, prompt, sessionId, parentMessageId, opts)
   opts: { thinking: true, search: true }

6. Catatan
   Token expired: timpa ./token.txt dengan value baru dari localStorage chat.deepseek.com.
   Rate limit: server balas "Pesan terlalu sering", tunggu lalu coba lagi.
*/

const axios = require('axios')
const https = require('https')
const vm = require('vm')
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

const headers = {
  'x-client-platform': 'android',
  'x-client-version': '2.10.0',
  'x-client-locale': 'id',
  'x-client-bundle-id': 'com.deepseek.chat',
  'x-client-timezone-offset': '25200',
  'x-device-model': 'RMX3085',
  'x-rangers-id': '7928357543624075270',
  'x-device-id': '7LZ22sTjo48eR1ML81zTGzz6ezKAFqiSNrzYN6qs46E=',
  'x-shumei-device-id': 'BXUdpLorzHOxzhmZ+/MYFHxvNrVSuSi1quzJxEEEvvorgg2/h8rTG9qWOV1Smfl4IV7hOzQ6nkZAxx1g+relwvw==',
  'user-agent': 'DeepSeek/2.10.0 Android/33',
  'accept': 'application/json',
  'accept-charset': 'UTF-8',
  'accept-encoding': 'gzip'
}

let workerCache = null
let wasmCache = null

function download(url) {
  return new Promise((resolve, reject) => {
    https.get(url, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => resolve(Buffer.concat(chunks)))
      res.on('error', reject)
    }).on('error', reject)
  })
}

async function loadAssets() {
  if (!workerCache) workerCache = (await download('https://static.deepseek.com/chat/static/33614.25c7f8f220.js')).toString()
  if (!wasmCache) wasmCache = await download('https://static.deepseek.com/chat/static/sha3_wasm_bg.7b9ca65ddd.wasm')
  return { workerScript: workerCache, wasmBuffer: wasmCache }
}

function buildPowToken(payload, answer) {
  return Buffer.from(JSON.stringify({
    algorithm: payload.algorithm,
    challenge: payload.challenge,
    salt: payload.salt,
    answer: answer,
    signature: payload.signature,
    target_path: payload.target_path
  })).toString('base64')
}

async function solvePow(payload) {
  const cleanPayload = {
    algorithm: payload.algorithm,
    challenge: payload.challenge,
    salt: payload.salt,
    difficulty: payload.difficulty,
    signature: payload.signature,
    expireAt: payload.expire_at || payload.expireAt
  }
  const { workerScript, wasmBuffer } = await loadAssets()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('PoW timeout')), 60000)
    // Emulasikan bagian WorkerGlobalScope yang dipakai worker PoW DeepSeek.
    // Beberapa build worker membaca identifier global `onmessage` sebelum
    // memasang handler. Properti ini harus tersedia sejak context dibuat.
    const messageListeners = new Set()
    const sandbox = {
      onmessage: null,
      console: { log: () => {}, warn: () => {}, error: () => {} },
      setTimeout, clearTimeout, setInterval, clearInterval,
      queueMicrotask,
      TextEncoder, TextDecoder, URL, Response, WebAssembly, crypto,
      location: {
        href: 'https://static.deepseek.com/chat/static/33614.25c7f8f220.js',
        origin: 'https://static.deepseek.com',
        toString: () => 'https://static.deepseek.com/chat/static/33614.25c7f8f220.js'
      },
      addEventListener: (type, listener) => {
        if (type === 'message' && typeof listener === 'function') messageListeners.add(listener)
      },
      removeEventListener: (type, listener) => {
        if (type === 'message') messageListeners.delete(listener)
      },
      dispatchEvent: event => {
        if (!event || typeof event !== 'object') return true
        if (!event.target) event.target = sandbox
        if (!event.currentTarget) event.currentTarget = sandbox
        if (typeof sandbox.onmessage === 'function') sandbox.onmessage.call(sandbox, event)
        for (const listener of messageListeners) listener.call(sandbox, event)
        return !event.defaultPrevented
      },
      close: () => {},
      fetch: async input => {
        if (String(input).includes('wasm')) return new Response(wasmBuffer, { headers: { 'content-type': 'application/wasm' } })
        throw new Error('Blocked ' + input)
      },
      postMessage: msg => {
        if (msg && msg.type === 'pow-answer') {
          clearTimeout(timer)
          resolve(buildPowToken(payload, msg.answer.answer))
        } else if (msg && msg.type === 'pow-error') {
          clearTimeout(timer)
          reject(new Error('PoW error: ' + (msg.error && msg.error.message ? msg.error.message : JSON.stringify(msg.error))))
        }
      }
    }
    sandbox.self = sandbox
    sandbox.window = sandbox
    sandbox.globalThis = sandbox
    const ctx = vm.createContext(sandbox)
    try {
      vm.runInContext(workerScript, ctx)
      setTimeout(() => {
        const hasOnMessage = typeof sandbox.onmessage === 'function'
        if (!hasOnMessage && messageListeners.size === 0) {
          clearTimeout(timer)
          return reject(new Error('Worker PoW tidak memasang message handler'))
        }
        sandbox.dispatchEvent({ type: 'message', data: { type: 'pow-challenge', challenge: cleanPayload } })
      }, 500)
    } catch (error) {
      clearTimeout(timer)
      reject(error)
    }
  })
}

async function getPowToken(token, targetPath) {
  const r = await axios.post('https://chat.deepseek.com/api/v0/chat/create_pow_challenge', { target_path: targetPath }, {
    headers: { ...headers, authorization: `Bearer ${token}`, 'content-type': 'application/json' }
  })
  return solvePow(r.data.data.biz_data.challenge)
}

async function createSession(token) {
  const r = await axios.post('https://chat.deepseek.com/api/v0/chat_session/create', {}, {
    headers: { ...headers, authorization: `Bearer ${token}`, 'content-type': 'application/json' }
  })
  const biz = r.data.data
  if (r.data.code !== 0 || biz.biz_code !== 0) throw new Error(biz.biz_msg || JSON.stringify(biz))
  return biz.biz_data.chat_session.id
}

function fragmentOp(state, id, op) {
  if (!op || typeof op !== 'object') return
  const frag = state.fragments.get(id) || { id, content: '' }
  if (op.p === 'content' && typeof op.v === 'string') {
    frag.content = op.o === 'SET' ? op.v : (frag.content || '') + op.v
    state.fragments.set(id, frag)
  } else if (op.p === 'references' && Array.isArray(op.v)) {
    frag.references = op.v
    state.fragments.set(id, frag)
  } else if (op.p === 'results' && Array.isArray(op.v)) {
    frag.results = op.v
    state.fragments.set(id, frag)
  }
}

function applyEvent(state, data) {
  if (typeof data === 'string') {
    if (data === '[DONE]') return
    try { data = JSON.parse(data) } catch (_) { return }
  }
  if (!data || typeof data !== 'object') return
  if (data.type === 'error' && data.finish_reason) {
    state.error = data.content || data.finish_reason
    state.finishReason = data.finish_reason
    return
  }
  if (data.v && data.v.response) {
    const resp = data.v.response
    if (resp.message_id) state.messageId = resp.message_id
    for (const f of resp.fragments || []) {
      state.fragments.set(f.id, { ...f })
      state.lastId = Math.max(state.lastId, f.id)
    }
    return
  }
  if (data.p === 'response' && data.o === 'BATCH' && Array.isArray(data.v)) {
    for (const item of data.v) {
      if (item.p === 'fragments' && Array.isArray(item.v)) {
        for (const f of item.v) {
          state.fragments.set(f.id, { ...f })
          state.lastId = Math.max(state.lastId, f.id)
        }
      }
    }
    return
  }
  if (data.p === 'response/fragments' && Array.isArray(data.v)) {
    for (const f of data.v) {
      state.fragments.set(f.id, { ...(state.fragments.get(f.id) || {}), ...f })
      state.lastId = Math.max(state.lastId, f.id)
    }
    return
  }
  const batch = typeof data.p === 'string' && data.p.match(/^response\/fragments\/(-?\d+)$/)
  if (batch && data.o === 'BATCH' && Array.isArray(data.v)) {
    const id = Number(batch[1]) < 0 ? state.lastId : Number(batch[1])
    for (const op of data.v) fragmentOp(state, id, op)
    return
  }
  const content = typeof data.p === 'string' && data.p.match(/^response\/fragments\/(-?\d+)\/content$/)
  if (content && typeof data.v === 'string') {
    const id = Number(content[1]) < 0 ? state.lastId : Number(content[1])
    fragmentOp(state, id, { p: 'content', o: data.o, v: data.v })
    return
  }
  if (Array.isArray(data.v) && data.v.length && typeof data.v[0] === 'object' && data.v[0].p) {
    for (const op of data.v) fragmentOp(state, state.lastId, op)
    return
  }
  if (typeof data.v === 'string' && !data.p) {
    fragmentOp(state, state.lastId, { p: 'content', o: data.o || 'APPEND', v: data.v })
  }
}

function parseSSE(state, chunk) {
  state.buffer += chunk.toString()
  const blocks = state.buffer.split(/\r?\n\r?\n/)
  state.buffer = blocks.pop() || ''
  for (const block of blocks) {
    let data = ''
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('data:')) data += (data ? '\n' : '') + line.slice(5).trim()
    }
    if (data) applyEvent(state, data)
  }
}

function collect(state) {
  const frags = [...state.fragments.values()].sort((a, b) => a.id - b.id)
  const thinking = frags.filter(f => f.type === 'THINK' && f.content).map(f => f.content).join('\n\n').trim()
  const reply = frags.filter(f => f.type === 'RESPONSE' && f.content).map(f => f.content).join('').trim()
  const search_results = []
  const seen = new Set()
  for (const f of frags) {
    for (const item of f.results || []) {
      if (item && item.url && !seen.has(item.url)) {
        seen.add(item.url)
        search_results.push(item)
      }
    }
  }
  return { reply, thinking, search_results, message_id: state.messageId }
}

async function chat(token, prompt, sessionId, parentMessageId = null, opts = {}) {
  const powToken = await getPowToken(token, '/api/v0/chat/completion')
  const payload = {
    chat_session_id: sessionId,
    parent_message_id: parentMessageId,
    prompt: prompt,
    ref_file_ids: opts.fileIds || [],
    thinking_enabled: !!opts.thinking,
    search_enabled: !!opts.search,
    audio_id: null,
    preempt: false,
    model_type: parentMessageId ? null : 'default',
    action: null,
    client_stream_id: new Date().toISOString().slice(0, 10).replace(/-/g, '') + '-' + crypto.randomBytes(8).toString('hex'),
    shumei_device_id: headers['x-shumei-device-id']
  }
  const r = await axios.post('https://chat.deepseek.com/api/v0/chat/completion', payload, {
    headers: {
      ...headers,
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'x-ds-pow-response': powToken
    },
    responseType: 'stream'
  })
  return new Promise((resolve, reject) => {
    const state = { buffer: '', fragments: new Map(), lastId: 0, messageId: null, error: null, finishReason: null }
    r.data.on('data', chunk => parseSSE(state, chunk))
    r.data.on('end', () => {
      if (state.error) return reject(new Error(state.error + (state.finishReason ? ' (' + state.finishReason + ')' : '')))
      resolve(collect(state))
    })
    r.data.on('error', reject)
  })
}

async function waitFile(token, fileId) {
  for (let i = 0; i < 120; i++) {
    const r = await axios.get('https://chat.deepseek.com/api/v0/file/fetch_files', {
      params: { file_ids: fileId },
      headers: { ...headers, authorization: `Bearer ${token}` }
    })
    const file = r.data.data.biz_data.files.find(f => f.id === fileId)
    if (file && file.status === 'SUCCESS') return file
    if (file && (file.status === 'FAILED' || file.status === 'ERROR')) throw new Error('Upload gagal: ' + JSON.stringify(file))
    await new Promise(r => setTimeout(r, 1000))
  }
  throw new Error('Timeout menunggu file')
}

async function uploadFile(token, filePath, opts = {}) {
  const buf = fs.readFileSync(filePath)
  const powToken = await getPowToken(token, '/api/v0/file/upload_file')
  const boundary = '----DeepSeek' + crypto.randomBytes(16).toString('hex')
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${path.basename(filePath)}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
    buf,
    Buffer.from(`\r\n--${boundary}--\r\n`)
  ])
  const r = await axios.post('https://chat.deepseek.com/api/v0/file/upload_file', body, {
    headers: {
      ...headers,
      authorization: `Bearer ${token}`,
      'x-ds-pow-response': powToken,
      'x-thinking-enabled': opts.thinking ? '1' : '0',
      'x-file-size': String(buf.length),
      'x-model-type': opts.modelType || 'default',
      'content-type': `multipart/form-data; boundary=${boundary}`
    }
  })
  const biz = r.data.data
  if (r.data.code !== 0 || biz.biz_code !== 0) throw new Error('Upload gagal: ' + (biz.biz_msg || JSON.stringify(biz)))
  return waitFile(token, biz.biz_data.id)
}

async function chatWithFile(token, filePath, prompt, sessionId, parentMessageId = null, opts = {}) {
  const file = await uploadFile(token, filePath, opts)
  const result = await chat(token, prompt, sessionId, parentMessageId, { ...opts, fileIds: [file.id] })
  result.file = file
  return result
}

async function chatWithImage(token, imagePath, prompt, sessionId, parentMessageId = null, opts = {}) {
  return chatWithFile(token, imagePath, prompt, sessionId, parentMessageId, opts)
}

function readToken() {
  if (process.env.DS_TOKEN) return process.env.DS_TOKEN
  try {
    const t = fs.readFileSync('./token.txt', 'utf8').trim()
    if (t) return t
  } catch (_) {}
  return null
}

module.exports = { headers, readToken, createSession, chat, uploadFile, waitFile, chatWithFile, chatWithImage, solvePow, getPowToken, parseSSE, collect, applyEvent }

if (require.main === module) {
  ;(async () => {
    const token = readToken()
    if (!token) throw new Error('Taruh token di ./token.txt')
    console.log('[+] token ok')

    const s1 = await createSession(token)
    let r = await chat(token, 'hai', s1)
    console.log('[1] ' + r.reply)
    r = await chat(token, 'namamu siapa?', s1, r.message_id)
    console.log('[2] ' + r.reply)

    const s2 = await createSession(token)
    let t = await chat(token, 'siapa presiden indonesia sekarang?', s2, null, { thinking: true, search: true })
    console.log('[3] thinking: ' + t.thinking.slice(0, 160))
    console.log('[3] reply: ' + t.reply)
    console.log('[3] sources: ' + t.search_results.length)
    t = await chat(token, 'jelaskan lebih singkat', s2, t.message_id, { thinking: true, search: true })
    console.log('[3] lanjut: ' + t.reply)

    const s3 = await createSession(token)
    const img = await chatWithImage(token, process.env.DS_IMAGE || '/data/home/1795929581971.jpg', 'gambar apa ini?', s3, null, { thinking: true })
    console.log('[4] ' + img.reply)

    const s4 = await createSession(token)
    const doc = await chatWithFile(token, process.env.DS_FILE || '/data/home/auralys.js', 'jelaskan file ini singkat', s4, null, { thinking: true })
    console.log('[5] ' + doc.reply)
  })().catch(error => {
    console.error('[!] ' + (error && error.message ? error.message : error))
    process.exit(1)
  })
}
