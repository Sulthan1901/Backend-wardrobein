# WardrobeIn Backend API

Backend REST API untuk **WardrobeIn** (Manajemen Lemari Digital & Rekomendasi Mix and Match Berbasis AI).
Stack: **Node.js + Express + TypeScript + `@supabase/supabase-js` v2** (PostgreSQL, RLS, Storage private `wardrobe-media`).

---

## 1. Menjalankan Proyek

```bash
npm install
cp .env.example .env     # lalu isi nilainya
npm run dev              # development (tsx watch)
npm run build && npm start   # production
npm run typecheck
```

Persyaratan: Node.js >= 18.17.

### Environment Variables

| Variabel | Wajib | Keterangan |
|---|---|---|
| `PORT` | – | Default `4000` |
| `CORS_ORIGINS` | – | Daftar origin dipisah koma. Default `http://localhost:5173` |
| `SUPABASE_URL` | ✅ | URL project Supabase |
| `SUPABASE_ANON_KEY` | ✅ | Dipakai untuk client user (RLS aktif) & signIn |
| `SUPABASE_SERVICE_ROLE_KEY` | ✅ | **Jangan diekspos ke frontend.** Hanya untuk operasi administratif |
| `STORAGE_BUCKET` | – | Default `wardrobe-media` |
| `SIGNED_URL_TTL_SECONDS` | – | Default `900` (15 menit) |
| `REFRESH_TOKEN_TTL_DAYS` | – | Default `7` |
| `AUTO_CONFIRM_EMAIL` | – | `true` = email langsung terkonfirmasi saat register |
| `CRON_SECRET` | untuk cron | Nilai header `x-cron-secret`. Jika kosong, endpoint cron nonaktif (503) |
| `AI_PROVIDER` | – | Default `fallback`. Nama provider AI aktif |
| `AI_TIMEOUT_MS` | – | Default `8000` |

---

## 2. Struktur Folder

```text
wardrobein-backend/
├── package.json
├── tsconfig.json
├── .env.example
└── src/
    ├── server.ts                    # bootstrap + graceful shutdown
    ├── app.ts                       # helmet, cors, json, routes, error handler
    ├── config/
    │   ├── env.ts                   # validasi env (zod)
    │   └── supabase.ts              # admin / anon / user client
    ├── types/
    │   └── wardrobe.types.ts
    ├── middlewares/
    │   ├── auth.middleware.ts       # validasi JWT + RPC current_app_user_id
    │   └── error.middleware.ts      # AppError, asyncHandler, error handler
    ├── services/
    │   ├── aiProvider.ts            # <-- ADAPTER AI (Michael Purba)
    │   ├── colorEngine.service.ts   # Rule-Based Color Engine
    │   ├── auth.service.ts          # register, login+lockout, logout, profil
    │   └── wardrobe.service.ts      # pakaian, storage, guardrail AI, riwayat, reminder
    ├── controllers/
    │   ├── auth.controller.ts
    │   ├── profile.controller.ts
    │   ├── wardrobe.controller.ts
    │   ├── outfit.controller.ts
    │   └── jobs.controller.ts
    └── routes/
        └── index.ts
```

---

## 3. Arsitektur Keamanan Singkat

- **Tiga jenis Supabase client**
  - `supabaseAdmin` (service role): hanya untuk cek/ubah `failed_login_count` & `locked_until`, cron reminder, operasi Storage (signed URL / hapus file) setelah kepemilikan diverifikasi, dan pengelolaan sesi Auth.
  - `createUserClient(token)`: seluruh query data pengguna, **tunduk pada RLS**.
  - `createAnonClient()`: dibuat baru per login agar state sesi tidak bocor antar request.
- **Anti-IDOR**: `id_user` selalu diambil dari JWT melalui RPC `current_app_user_id`, bukan dari parameter klien.
- **Signed URL** seluruh foto berumur **900 detik**.
- Rate limit pada `/auth/register`, `/auth/login` (50 req / 15 menit) dan `/outfits/ai-recommend` (10 req / menit).
- Pesan login gagal bersifat generik (mencegah user enumeration).
- Error handler tidak membocorkan detail internal dan tidak mencatat atribut personalisasi.

### Format respons

```jsonc
// sukses
{ "success": true, "message": "...", "data": { } }

// gagal
{ "success": false, "code": "VALIDATION_ERROR", "message": "...", "errors": [ { "field": "password", "message": "..." } ] }
```

Semua endpoint selain `/auth/register`, `/auth/login`, dan `/jobs/*` memerlukan header:

```
Authorization: Bearer <access_token>
```

---

## 4. Dokumentasi Endpoint

Base URL: `http://localhost:4000/api`

### A. Autentikasi

#### `POST /auth/register`
```json
{ "username": "salsa", "email": "salsa@mail.com", "password": "Rahasia!123" }
```
- `username` 3–50 karakter, `email` valid, `password` min. 8 karakter dan **wajib ≥ 1 simbol**.
- Membuat akun via `auth.admin.createUser` dengan `user_metadata.username` (diisi ke `public.users` oleh trigger). Jika trigger tidak membuat baris, akun Auth di-rollback.
- Respons `201`; `409` bila username/email sudah dipakai.

#### `POST /auth/login`
```json
{ "email": "salsa@mail.com", "password": "Rahasia!123" }
```
Alur:
1. Cek `locked_until` > sekarang → **`423 Locked`** + sisa menit (`details.retry_after_minutes`).
2. Verifikasi password lewat Supabase Auth.
3. Gagal → `failed_login_count + 1`; mencapai **5 kali dalam 15 menit** → `locked_until = now + 15 menit`.
4. Sukses → reset `failed_login_count = 0`, `locked_until = NULL`, catat `refresh_token` (disimpan sebagai hash SHA-256), kembalikan token + profil.

```jsonc
{
  "success": true,
  "data": {
    "token_type": "bearer",
    "access_token": "...",
    "refresh_token": "...",
    "expires_in": 3600,
    "expires_at": 1767000000,
    "user": { "id_user": 1, "username": "salsa", "tone_warna": { }, "style": { } }
  }
}
```

#### `POST /auth/logout` 🔒
```json
{ "refresh_token": "opsional" }
```
- Dengan `refresh_token`: hanya sesi itu yang di-`revoked`.
- Tanpa body: semua sesi aktif user di-`revoked` dan sesi Supabase diakhiri global.

### B. Profil & Color Tone

#### `GET /api/profile` 🔒
Mengembalikan data `public.users` + relasi `tone_warna` dan `style` (default) + `foto_profil_signed_url`.

#### `PATCH /api/profile` 🔒
```json
{
  "nama_profil": "Salsa",
  "id_tone": 2,
  "id_style_default": 1,
  "notifikasi_pengingat": true
}
```
- `id_tone` boleh `null` atau id tone (`Cool` / `Neutral` / `Warm` / `None`).
- Minimal satu field; field di luar daftar ditolak (`strict`).

### C. Katalog & Riwayat

#### `PATCH /api/wardrobe/:id_pakaian` 🔒
```json
{
  "nama_item": "Kemeja Linen",
  "id_kategori": 1,
  "id_style": 2,
  "warna_dominan": "#9CAF88",
  "kelompok_warna": "netral",
  "catatan": "Beli bulan lalu",
  "new_url_foto": "12/kemeja-linen-v2.webp"
}
```
- Semua field opsional (minimal satu). `warna_dominan` harus HEX 6 digit.
- Jika `warna_dominan` diubah tanpa `kelompok_warna`, kelompok dipetakan otomatis (`mapHexToColorGroup`).
- `new_url_foto`: path harus diawali `<id_user>/` atau `<auth_id>/`, berekstensi jpg/jpeg/png/webp, dan objeknya harus sudah ada di bucket. Setelah DB berhasil diperbarui, **file lama dihapus** dari bucket; jika DB gagal, file baru dibersihkan. Tidak ada file yatim.
- Respons memuat `signed_url` (900 detik).

#### `GET /api/outfits/history?status=dipakai|selesai&page=1&limit=20` 🔒
Join `riwayat_pemakaian` → `outfit` → `outfit_item` → `pakaian`, dengan **batch signed URL** untuk seluruh foto.

```jsonc
{
  "success": true,
  "data": {
    "items": [{
      "id_riwayat": 10,
      "status": "dipakai",
      "tanggal_pakai": "...",
      "tanggal_kembali": null,
      "can_return": true,            // tombol "Kembalikan" -> RPC return_outfit_insert
      "outfit": {
        "id_outfit": 5, "nama_outfit": "...", "sumber": "ai", "skor_keserasian_warna": 0.9,
        "atasan":  { "id_pakaian": 1, "nama_item": "...", "signed_url": "https://..." },
        "bawahan": { "id_pakaian": 2, "nama_item": "...", "signed_url": "https://..." }
      }
    }],
    "signed_url_expires_in": 900, "page": 1, "limit": 20
  }
}
```
> Tombol **Kembalikan** dipanggil frontend langsung ke RPC `return_outfit_insert` dengan sesi user.

### D. AI Mix & Match

#### `POST /api/outfits/ai-recommend` 🔒
```json
{ "id_style": 1, "catatan_acara": "Kuliah pagi" }
```
Alur:
1. Ambil item `status = 'closet'`, pisahkan atasan/bawahan. Kurang dari 1 atasan **atau** 1 bawahan → `400 INSUFFICIENT_CLOSET`.
2. Ambil `id_tone` + `aturan_warna` aktif. Jika tone aktif (bukan `NULL`/`None`), hitung pasangan lolos filter beserta `skor_keserasian`. Tidak ada yang lolos → respons kosong + `fallbackToManual: true`.
3. Panggil `aiProvider.generateRecommendations()` dengan **timeout 8 detik** (`AbortController`).
4. **Guardrail** memvalidasi output AI (lihat bagian 5).
5. Tambahkan `signed_url` foto (batch, 900 detik).

Sukses:
```jsonc
{
  "success": true,
  "data": {
    "recommendations": [{
      "rank": 1,
      "id_pakaian_atasan": 1, "id_pakaian_bawahan": 2,
      "atasan":  { "id_pakaian": 1, "nama_item": "...", "warna_dominan": "#768875", "signed_url": "..." },
      "bawahan": { "id_pakaian": 2, "nama_item": "...", "warna_dominan": "#C5A880", "signed_url": "..." },
      "skor_keserasian": 0.92,
      "label_keserasian": "Serasi",
      "alasan": "..."
    }],
    "meta": { "provider": "fallback-rule-based", "tone_active": true, "signed_url_expires_in": 900, "rejected": 0 }
  }
}
```

AI gagal / timeout (`504` untuk timeout, `503` untuk error lain):
```json
{ "success": false, "fallbackToManual": true, "message": "Layanan AI sedang sibuk, silakan gunakan Manual Studio." }
```

### E. Cron Reminder

#### `GET /api/jobs/wearing-reminders`
Header: `x-cron-secret: <CRON_SECRET>`

Mengembalikan pengguna (`notifikasi_pengingat = true`, akun aktif) yang memiliki riwayat `status = 'dipakai'` dengan `tanggal_pakai <= now - 3 hari`, beserta nama outfit/item yang belum dikembalikan. Pengiriman notifikasi (email/push) belum diimplementasikan; endpoint hanya menyediakan datanya.

```jsonc
{
  "success": true,
  "data": {
    "generated_at": "...", "threshold_days": 3, "total_users": 1,
    "users": [{
      "user": { "id_user": 1, "username": "salsa", "email": "...", "nama_profil": "..." },
      "belum_dikembalikan": [{
        "id_riwayat": 10, "nama_outfit": "...", "tanggal_pakai": "...", "hari_dipakai": 4,
        "items": [ { "posisi": "atasan", "nama_item": "..." }, { "posisi": "bawahan", "nama_item": "..." } ]
      }]
    }]
  }
}
```

---

## 5. Panduan Integrasi AI (untuk Michael Purba)

Seluruh integrasi AI eksternal cukup dikerjakan di **`src/services/aiProvider.ts`**. Controller, timeout, guardrail, signed URL, dan fallback **tidak perlu diubah**.

### Kontrak

```ts
interface IAiRecommendationProvider {
  readonly name: string;
  generateRecommendations(context: AiPromptContext): Promise<AiRawRecommendation[]>;
}
```

- **Input** `AiPromptContext`: `atasan[]`, `bawahan[]`, `candidatePairs[]` (sudah lolos filter tone + skor), `tone`, `style`, `catatanAcara`, `maxResults` (5), dan `signal`.
- **Output** `AiRawRecommendation[]`: `{ id_pakaian_atasan, id_pakaian_bawahan, alasan? }`.

### Langkah

1. Buat class baru yang meng-implement `IAiRecommendationProvider` (template kerangka OpenAI ada di komentar paling bawah file).
2. Daftarkan di `createProviderFromEnv()`:
   ```ts
   case 'openai': return new OpenAiRecommendationProvider();
   ```
3. Set `AI_PROVIDER=openai` dan API key di `.env`.

### Aturan wajib

- **Teruskan `context.signal`** ke `fetch`/SDK agar request ikut dibatalkan saat timeout 8 detik.
- Lempar `Error` biasa jika API gagal. Controller yang mengubahnya menjadi respons `fallbackToManual`.
- `catatanAcara` adalah **input pengguna yang tidak dipercaya**: jangan taruh di system prompt, taruh di blok user dengan pembatas jelas.
- Jangan kirim email/username/data profil ke API eksternal dan jangan log prompt/respons lengkap.
- API key hanya dari environment/secrets manager.

### Guardrail otomatis (`validateAiOutput`)

Output AI ditolak jika: id bukan integer, item bukan milik user atau bukan `closet`, tipe tidak sesuai (atasan/bawahan tertukar), pasangan duplikat, atau (bila tone aktif) pasangan tidak punya aturan warna aktif. Hasil diurutkan menurut skor dan dipotong maksimal **5 kombinasi**.

---

## 6. Asumsi & Hal yang Perlu Disesuaikan

| # | Asumsi | Lokasi |
|---|---|---|
| 1 | Jendela 15 menit lockout memakai `waktu_diperbarui` sebagai penanda kegagalan terakhir (tidak ada kolom khusus). Update counter tidak atomik, untuk produksi sebaiknya dibuat RPC | `auth.service.ts` |
| 2 | Status `refresh_token` memakai `'active'` dan `'revoked'` | konstanta `REFRESH_ACTIVE` di `auth.service.ts` |
| 3 | Path foto baru harus berawalan `<id_user>/` atau `<auth_id>/` | `wardrobe.service.ts` |
| 4 | Nama kelompok warna hasil pemetaan HEX: `netral`, `hangat`, `dingin`. Harus sama dengan seed `aturan_warna` | `colorEngine.service.ts` |
| 5 | Ambang label keserasian: ≥ 0.8 Serasi, ≥ 0.5 Cukup Serasi, selain itu Kontras | `labelKeserasian()` |
| 6 | Maksimal 40 pasangan kandidat dikirim ke AI | `outfit.controller.ts` |
| 7 | RLS mengizinkan user terautentikasi membaca tabel master (`aturan_warna`, `style`, `tone_warna`, `kategori`) | policy Supabase |

---

## 7. Belum Tercakup

- Wrapper endpoint untuk RPC `return_outfit_insert` dan `use_outfit_pop` (frontend dapat memanggilnya langsung).
- Endpoint refresh token.
- Pengiriman notifikasi dari cron.
- Endpoint CRUD pakaian lain (`GET`/`POST`/`DELETE /wardrobe`) dan penyimpanan outfit manual.

---

## 8. Contoh Uji Cepat (curl)

```bash
# Login
curl -X POST localhost:4000/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"salsa@mail.com","password":"Rahasia!123"}'

# Rekomendasi AI
curl -X POST localhost:4000/api/outfits/ai-recommend \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"id_style":1}'

# Cron
curl localhost:4000/api/jobs/wearing-reminders -H "x-cron-secret: $CRON_SECRET"
```
