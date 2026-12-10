# OURIN AI API Gateway

Satu server Node.js untuk tiga cara penggunaan sekaligus:

1. **Multi-AI** — pilih provider melalui `model: "deepseek"` atau `model: "dola"`.
2. **Endpoint terpisah** — gunakan `/api/deepseek/*` dan `/api/dola/*`.
3. **OURIN Core / adaptive routing** — gunakan `model: "auto"` atau `model: "ourin"`; router memilih provider dan dapat fallback ketika provider utama gagal.

Adapter didasarkan pada dua source code yang disertakan: `deepseek.js` dan `dola.js`.

> **Penting:** kedua adapter memakai endpoint internal/non-publik aplikasi, bukan API resmi yang dijamin stabil. Perubahan server aplikasi dapat membuat adapter berhenti bekerja. Gunakan hanya akun dan akses yang memang menjadi hak Anda, patuhi ketentuan layanan provider, dan jangan pernah membagikan token. Tidak ada jaminan uptime atau dukungan resmi dari DeepSeek/Dola.

## 1. Persyaratan

- Node.js 18.17 atau lebih baru
- npm
- Token sesi DeepSeek yang sah untuk akun Anda (untuk fitur DeepSeek)
- Koneksi internet ke layanan provider

Dola menggunakan alur guest/device yang sudah ada di source Dola yang diberikan. Setiap `sessionId` dan API key mendapatkan file sesi Dola terpisah.

## 2. Instalasi

```bash
npm install
cp .env.example .env
```

Buat API key acak dengan perintah berikut:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Edit `.env` (tempel hasil perintah sebagai `API_KEYS`):

```env
API_KEYS=isi-dengan-hasil-generate-64-karakter-hex
DS_TOKEN=token-sesi-deepseek-anda
HOST=0.0.0.0
PORT=3000
AUTO_DEFAULT_PROVIDER=deepseek
```

`DS_TOKEN` boleh dikosongkan jika hanya memakai Dola. Jangan commit `.env`, `token.txt`, atau folder `data/` ke Git.

Jalankan server:

```bash
npm start
```

Tes cepat:

```bash
curl http://localhost:3000/api/health
```

Semua endpoint di bawah selain `/api/health` memerlukan API key.

## 3. Deployment Render (OURIN private API)

Repository ini menyertakan `render.yaml` sebagai Render Blueprint. Konfigurasinya memakai Node.js Web Service di region Singapore, health check `/api/health`, dan persistent disk 1 GB pada `/opt/render/project/src/data`. Disk diperlukan agar sesi DeepSeek dan Dola tidak hilang saat service restart atau deploy. Persistent disk memerlukan paket berbayar Render; jangan menghapus disk jika data sesi masih diperlukan.

### Langkah deploy

1. Buat repository Git privat dan upload seluruh isi folder `ourin-ai-api` (termasuk `render.yaml`). Jangan upload `.env`, token, atau isi runtime `data/`.
2. Buka Render Dashboard → **New** → **Blueprint**, lalu hubungkan repository tersebut.
3. Review Blueprint `ourin-ai-api` dan buat service. Blueprint menetapkan build command `npm install`, start command `npm start`, health check `/api/health`, region Singapore, serta persistent disk. Paket `starter` pada YAML adalah pilihan instance berbayar agar persistent disk dapat dipakai; sesuaikan paket sebelum membuat service bila perlu.
4. Saat Render meminta secret, isi `API_KEYS` dengan API key privat yang dibuat sendiri dan `DS_TOKEN` dengan token sesi DeepSeek yang sah. `DS_TOKEN` boleh kosong jika hanya memakai Dola. Jangan masukkan secret ke Git atau frontend.
5. Tunggu deploy berstatus **Live**, lalu buka `https://NAMA-SERVICE.onrender.com/api/health`. Health check ini memang tidak memerlukan API key.
6. Tes endpoint terlindungi dengan API key dari perangkat/server milikmu. Jangan menaruh API key privat di kode frontend/browser publik. Untuk website publik, panggil OURIN API dari backend website milikmu; untuk aplikasi Android, jangan anggap key yang ditanam di APK sebagai secret yang tidak bisa diekstrak.

### Environment variables di Render

| Key | Nilai |
|---|---|
| `API_KEYS` | Wajib. Secret acak 64 karakter hex (atau beberapa key dipisahkan koma). |
| `DS_TOKEN` | Token sesi DeepSeek; boleh kosong bila tidak memakai DeepSeek. |
| `HOST` | `0.0.0.0` |
| `NODE_ENV` | `production` |
| `AUTO_DEFAULT_PROVIDER` | `deepseek` atau `dola` |
| `CORS_ORIGINS` | Opsional; origin website yang diizinkan, pisahkan dengan koma. |
| `RATE_LIMIT_WINDOW_MS` | `60000` |
| `RATE_LIMIT_MAX` | `60` |
| `UPLOAD_LIMIT_MB` | `20` |
| `REQUEST_TIMEOUT_MS` | `180000` |

Render menyediakan port melalui environment `PORT`; aplikasi sudah membaca `process.env.PORT`, jadi jangan mengunci port produksi ke angka tertentu.

### Catatan paket dan penyimpanan

- Paket Free Render dapat spin down setelah 15 menit tanpa trafik. Cold start bisa membuat request pertama lebih lambat.
- Persistent disk hanya mempertahankan file yang ditulis di bawah mount path. Path di Blueprint sengaja diarahkan ke folder `data/` yang dipakai aplikasi.
- Persistent disk terikat pada satu instance; deployment ini adalah baseline single-instance. Jangan menambah beberapa instance untuk berbagi file sesi. Jika nanti butuh scale-out, pindahkan state ke database/Redis bersama.
- Render Blueprint bisa membuat service dan disk sesuai deklarasi YAML. Periksa biaya paket dan disk pada Dashboard sebelum konfirmasi.

### Tes setelah deploy

```bash
# Health check (tanpa key)
curl https://NAMA-SERVICE.onrender.com/api/health

# Daftar model (butuh private API key)
curl https://NAMA-SERVICE.onrender.com/api/models \
  -H "Authorization: Bearer API_KEY_ANDA"

# Chat OURIN (butuh private API key)
curl https://NAMA-SERVICE.onrender.com/api/chat \
  -H "Authorization: Bearer API_KEY_ANDA" \
  -H "Content-Type: application/json" \
  -d '{"model":"auto","sessionId":"uji-001","message":"Halo OURIN"}'
```

## 4. Autentikasi

Pakai salah satu format:

```http
Authorization: Bearer API_KEY_ANDA
```

atau:

```http
X-API-Key: API_KEY_ANDA
```

`API_KEYS` mendukung beberapa API key yang dipisahkan koma. Sesi dipisahkan berdasarkan API key sehingga dua konsumen berbeda tidak berbagi percakapan walaupun memakai `sessionId` yang sama.

## 5. Endpoint

| Method | Endpoint | Keterangan |
|---|---|---|
| GET | `/api/health` | Health check tanpa autentikasi |
| GET | `/api/models` | Daftar model dan kemampuan |
| POST | `/api/chat` | Gateway multi-AI; pilih `model` |
| POST | `/api/ourin/chat` | OURIN adaptive router |
| POST | `/api/deepseek/chat` | DeepSeek khusus |
| POST | `/api/dola/chat` | Dola/Nova khusus |
| POST | `/api/chat/file` | Upload gambar/dokumen; dirutekan ke DeepSeek |
| POST | `/api/deepseek/image` | Analisis gambar DeepSeek |
| POST | `/api/deepseek/file` | Analisis dokumen DeepSeek |
| POST | `/api/sessions/new` | Buat ID sesi baru / reset state DeepSeek pada ID itu |
| POST | `/api/dola/new` | Reset percakapan Dola untuk `sessionId` yang diberikan |

### Chat umum / auto router

```bash
curl http://localhost:3000/api/chat \
  -H 'Authorization: Bearer API_KEY_ANDA' \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "auto",
    "sessionId": "chat-001",
    "message": "Halo, perkenalkan dirimu"
  }'
```

Nilai model:

- `auto` atau `ourin`: adaptive router.
- `deepseek`: memaksa DeepSeek.
- `dola` atau alias `nova`: memaksa Dola.

Default provider untuk pesan teks biasa di mode auto diatur melalui `AUTO_DEFAULT_PROVIDER`. Secara default adalah DeepSeek. Permintaan yang mengaktifkan `thinking` atau `search`, dan permintaan dengan lampiran, diarahkan ke DeepSeek karena kemampuan tersebut tersedia di adapter DeepSeek yang diberikan. Jika provider pilihan auto gagal sebelum stream dimulai, router mencoba provider lainnya. Untuk streaming yang sudah mengirim potongan ke client, fallback tidak dapat mengulang jawaban tanpa membuat stream ambigu. Permintaan yang secara eksplisit memilih provider tidak melakukan fallback. Request pada `sessionId` yang sama diantrikan agar urutan percakapan terjaga.

### Thinking dan web search

```json
{
  "model": "deepseek",
  "sessionId": "research-001",
  "message": "Jelaskan perkembangan AI terbaru",
  "options": {
    "thinking": true,
    "search": true
  }
}
```

### Percakapan lanjutan

Kirim `sessionId` yang sama untuk melanjutkan percakapan. State `parent_message_id` DeepSeek disimpan server-side. State sesi Dola disimpan dalam file terpisah dan dipartisi berdasarkan API key.

### Upload gambar atau dokumen

Gunakan `multipart/form-data` dengan field `file` dan field teks `message`, serta opsional `sessionId` dan opsi `thinking`/`search`.

```bash
curl http://localhost:3000/api/chat/file \
  -H 'Authorization: Bearer API_KEY_ANDA' \
  -F 'message=Jelaskan isi file ini' \
  -F 'sessionId=docs-001' \
  -F 'file=@dokumen.pdf'
```

Ukuran maksimum default 20 MB; ubah melalui `UPLOAD_LIMIT_MB`. Tipe file dibatasi berdasarkan ekstensi di `server.js`.

### Streaming

Tambahkan `"options": { "stream": true }` pada JSON chat atau `stream=true` pada field multipart. Endpoint mengirim Server-Sent Events dengan event `delta`, `meta`, `done`, dan `error`.

- **Dola:** meneruskan potongan teks yang diterima dari SSE provider.
- **DeepSeek:** source adapter saat ini mengumpulkan SSE upstream lalu mengembalikan hasil lengkap. Gateway mengirim jawaban sebagai satu event `delta` setelah selesai; jadi ini bukan token-by-token streaming untuk DeepSeek.

## 6. Format respons

Chat sukses mengembalikan bentuk umum:

```json
{
  "ok": true,
  "provider": "deepseek",
  "model": "deepseek",
  "sessionId": "chat-001",
  "reply": "Halo! ...",
  "thinking": "",
  "search_results": [],
  "messageId": "..."
}
```

Field tambahan bisa berbeda menurut provider. Pada auto fallback, respons mencakup `fallbackFrom` dan header `X-OURIN-Fallback-From`.

## 7. Struktur proyek

```text
ourin-ai-api/
├── server.js              # Express API gateway, auth, routing, upload, SSE
├── deepseek.js            # Adapter dari file DeepSeek yang diberikan
├── dola.js                # Adapter dari file Dola/Nova yang diberikan
├── dola-worker.js         # Worker terisolasi per request/session Dola
├── src/
│   ├── dola-client.js     # IPC client untuk worker Dola
│   └── store.js           # State session DeepSeek
├── data/                  # State runtime; jangan dibagikan atau di-commit
├── .env.example
├── render.yaml            # Render Blueprint + persistent disk
├── .gitignore
└── package.json
```

## 8. Catatan deployment dan keamanan

- Jalankan di belakang HTTPS reverse proxy (misalnya Nginx/Caddy) saat diakses dari internet.
- Gunakan API key acak minimal 32 byte; rotasi jika pernah bocor.
- Jangan mengirim `DS_TOKEN` ke frontend atau bot client. Simpan hanya di server.
- Jangan membuka port server ke internet sebelum autentikasi dan firewall dikonfigurasi.
- Tambahkan backup terenkripsi untuk folder `data/` jika state percakapan perlu dipertahankan.
- Rate limit default 60 request per API key per menit; atur melalui `RATE_LIMIT_WINDOW_MS` dan `RATE_LIMIT_MAX`.
- Folder `data/dola-sessions` berisi kredensial/session provider. Lindungi seperti secret dan hapus ketika tidak diperlukan.
- Ini adalah baseline satu proses/satu instance. Untuk multi-instance, pindahkan session store ke Redis/DB dan sediakan penyimpanan bersama yang terenkripsi.

## 9. Verifikasi

```bash
npm run check
```

Perintah tersebut memeriksa sintaks semua file JavaScript. Panggilan ke provider sebenarnya tetap membutuhkan token/akses yang valid dan koneksi internet.
