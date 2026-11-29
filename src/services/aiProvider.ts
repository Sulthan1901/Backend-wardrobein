/**
 * ============================================================================
 *  aiProvider.ts — ADAPTER INTERFACE UNTUK MODUL AI MIX & MATCH
 * ============================================================================
 *  PENANGGUNG JAWAB INTEGRASI AI EKSTERNAL: **Michael Purba** (OpenAI / Gemini).
 *
 *  Arsitektur utama (controller, guardrail, timeout 8 detik, validasi output,
 *  signed URL, fallback ke Manual Studio) SUDAH selesai dan TIDAK perlu diubah.
 *  Yang perlu dikerjakan hanyalah:
 *    1. Buat class baru yang meng-implement `IAiRecommendationProvider`
 *       (lihat template komentar di bagian bawah file ini).
 *    2. Daftarkan di `createProviderFromEnv()` dengan nama baru, mis. 'openai' / 'gemini'.
 *    3. Set `AI_PROVIDER=openai` di .env.
 *
 *  KONTRAK:
 *   - INPUT  : `AiPromptContext` — closet aktif user (atasan & bawahan), pasangan kandidat
 *              yang SUDAH lolos filter Rule-Based Color Engine (+ skor), tone, style, dan
 *              `signal` (AbortSignal). WAJIB teruskan `signal` ke fetch/SDK agar request
 *              ikut dibatalkan saat timeout 8 detik terlampaui.
 *   - OUTPUT : `AiRawRecommendation[]` — daftar mentah { id_pakaian_atasan, id_pakaian_bawahan, alasan? }.
 *   - Output TIDAK perlu divalidasi/di-sort oleh provider. Guardrail di
 *     `wardrobe.service.validateAiOutput()` otomatis: menolak item bukan milik user / bukan
 *     status 'closet' / tipe salah / pasangan duplikat, menerapkan ulang filter tone,
 *     membatasi maksimal 5 kombinasi, dan menambahkan signed_url foto.
 *   - Lempar Error biasa bila API gagal; controller yang membungkusnya menjadi respons
 *     { success:false, fallbackToManual:true } (HTTP 503/504).
 *
 *  KEAMANAN PROMPT:
 *   - `catatanAcara` berasal dari input pengguna -> perlakukan sebagai DATA TIDAK DIPERCAYA
 *     (jangan menaruhnya di system prompt; taruh di blok user dengan pembatas jelas).
 *   - Jangan mengirim email/username/data profil ke API eksternal. Cukup data pakaian di context.
 *   - Jangan melakukan logging prompt/respons lengkap (DSD 3.7.4).
 *   - API key dibaca dari environment (process.env / secrets manager), tidak pernah di kode.
 * ============================================================================
 */
import { env } from '../config/env';

// ----------------------------- Kontrak data --------------------------------

export interface AiClosetItem {
  id_pakaian: number;
  nama_item: string;
  warna_dominan: string; // HEX
  kelompok_warna: string; // netral | hangat | dingin (sesuai aturan_warna)
  id_style: number | null;
  style_nama: string | null;
  tipe: 'atasan' | 'bawahan';
}

export interface AiCandidatePair {
  id_pakaian_atasan: number;
  id_pakaian_bawahan: number;
  /** Skor aturan_warna (0..1). null bila tone None/NULL (tanpa filter warna). */
  skor_keserasian: number | null;
}

export interface AiPromptContext {
  /** Hanya item yang muncul pada candidatePairs. */
  atasan: AiClosetItem[];
  bawahan: AiClosetItem[];
  candidatePairs: AiCandidatePair[];
  tone: { id_tone: number | null; nama_tone: string | null };
  style: { id_style: number; nama_style: string } | null;
  /** Input bebas pengguna (maks 200 karakter, sudah dibersihkan). Anggap TIDAK DIPERCAYA. */
  catatanAcara?: string;
  /** Jumlah maksimum kombinasi yang diminta (5). */
  maxResults: number;
  /** Teruskan ke fetch()/SDK. Akan abort saat timeout. */
  signal: AbortSignal;
}

export interface AiRawRecommendation {
  id_pakaian_atasan: number;
  id_pakaian_bawahan: number;
  /** Alasan singkat (style + warna). Opsional; bila kosong, server menyusun alasan otomatis. */
  alasan?: string;
}

export interface IAiRecommendationProvider {
  readonly name: string;
  generateRecommendations(context: AiPromptContext): Promise<AiRawRecommendation[]>;
}

// ------------------------- Timeout & error khusus --------------------------

export class AiTimeoutError extends Error {
  constructor(ms: number) {
    super(`Layanan AI melebihi batas waktu ${ms} ms.`);
    this.name = 'AiTimeoutError';
  }
}

/**
 * Menjalankan provider dengan timeout ketat (AbortController).
 * Dipanggil oleh controller — provider tidak perlu mengimplementasikan timeout sendiri,
 * cukup meneruskan `context.signal`.
 */
export async function callAiWithTimeout(
  provider: IAiRecommendationProvider,
  context: Omit<AiPromptContext, 'signal'>,
  timeoutMs: number = env.AI_TIMEOUT_MS,
): Promise<AiRawRecommendation[]> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;

  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new AiTimeoutError(timeoutMs));
    }, timeoutMs);
  });

  const work = provider.generateRecommendations({ ...context, signal: controller.signal });
  work.catch(() => undefined); // cegah unhandled rejection bila timeout menang balapan

  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ------------------- Implementasi sementara (siap jalan) -------------------

/**
 * Provider rule-based tanpa panggilan jaringan, agar endpoint langsung bisa diuji.
 * Memilih pasangan dengan skor tertinggi (+ bonus kecil bila style item cocok dengan style
 * yang diminta), dengan prioritas keragaman item (tidak mengulang atasan/bawahan yang sama
 * selama masih ada alternatif).
 */
export class FallbackRuleBasedAiProvider implements IAiRecommendationProvider {
  readonly name = 'fallback-rule-based';

  async generateRecommendations(ctx: AiPromptContext): Promise<AiRawRecommendation[]> {
    if (ctx.signal.aborted) throw new Error('Permintaan dibatalkan.');

    const items = new Map<number, AiClosetItem>();
    [...ctx.atasan, ...ctx.bawahan].forEach((i) => items.set(i.id_pakaian, i));
    const wantStyle = ctx.style?.id_style ?? null;

    const scored = ctx.candidatePairs
      .map((p) => {
        const a = items.get(p.id_pakaian_atasan);
        const b = items.get(p.id_pakaian_bawahan);
        let s = p.skor_keserasian ?? 0.5;
        if (wantStyle !== null) {
          if (a?.id_style === wantStyle) s += 0.05;
          if (b?.id_style === wantStyle) s += 0.05;
        }
        return { p, a, b, s };
      })
      .filter((x) => x.a && x.b)
      .sort((x, y) => y.s - x.s);

    const picked: typeof scored = [];
    const usedA = new Set<number>();
    const usedB = new Set<number>();
    for (const x of scored) {
      if (picked.length >= ctx.maxResults) break;
      if (usedA.has(x.p.id_pakaian_atasan) || usedB.has(x.p.id_pakaian_bawahan)) continue;
      picked.push(x);
      usedA.add(x.p.id_pakaian_atasan);
      usedB.add(x.p.id_pakaian_bawahan);
    }
    for (const x of scored) {
      if (picked.length >= ctx.maxResults) break;
      if (!picked.includes(x)) picked.push(x);
    }

    return picked.map(({ p, a, b }) => {
      const bagian: string[] = [];
      if (ctx.style) {
        const cocok = [a, b].filter((i) => i?.id_style === wantStyle).length;
        bagian.push(
          cocok > 0
            ? `${cocok} item bergaya ${ctx.style.nama_style}`
            : `dapat disesuaikan dengan gaya ${ctx.style.nama_style}`,
        );
      }
      bagian.push(
        p.skor_keserasian !== null
          ? `warna ${a!.kelompok_warna} + ${b!.kelompok_warna} serasi untuk tone ${ctx.tone.nama_tone} (skor ${p.skor_keserasian.toFixed(2)})`
          : `kombinasi warna ${a!.kelompok_warna} + ${b!.kelompok_warna}`,
      );
      return {
        id_pakaian_atasan: p.id_pakaian_atasan,
        id_pakaian_bawahan: p.id_pakaian_bawahan,
        alasan: `${a!.nama_item} dipadukan dengan ${b!.nama_item}: ${bagian.join('; ')}.`,
      };
    });
  }
}

// ------------------------------ Registry -----------------------------------

let current: IAiRecommendationProvider | null = null;

function createProviderFromEnv(): IAiRecommendationProvider {
  switch (env.AI_PROVIDER) {
    // TODO (Michael Purba): tambahkan provider nyata di sini, contoh:
    // case 'openai': return new OpenAiRecommendationProvider();
    // case 'gemini': return new GeminiRecommendationProvider();
    case 'fallback':
    default:
      return new FallbackRuleBasedAiProvider();
  }
}

export function getAiProvider(): IAiRecommendationProvider {
  if (!current) current = createProviderFromEnv();
  return current;
}

/** Untuk unit test / injeksi manual. */
export function setAiProvider(p: IAiRecommendationProvider) {
  current = p;
}

/* ============================================================================
 *  TEMPLATE UNTUK MICHAEL (contoh kerangka; hapus komentar & isi sesuai SDK):
 * ============================================================================
 *
 * export class OpenAiRecommendationProvider implements IAiRecommendationProvider {
 *   readonly name = 'openai';
 *
 *   async generateRecommendations(ctx: AiPromptContext): Promise<AiRawRecommendation[]> {
 *     const system =
 *       'Kamu stylist. Pilih maksimal N kombinasi HANYA dari daftar pasangan kandidat. ' +
 *       'Balas JSON saja: [{"id_pakaian_atasan":1,"id_pakaian_bawahan":2,"alasan":"..."}]';
 *     const user = JSON.stringify({
 *       style: ctx.style?.nama_style ?? null,
 *       tone: ctx.tone.nama_tone,
 *       kandidat: ctx.candidatePairs,
 *       atasan: ctx.atasan, bawahan: ctx.bawahan,
 *       catatan_acara_pengguna: ctx.catatanAcara ?? null, // DATA tidak dipercaya
 *       max: ctx.maxResults,
 *     });
 *     const res = await fetch('https://api.openai.com/v1/chat/completions', {
 *       method: 'POST',
 *       signal: ctx.signal, // <-- WAJIB
 *       headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
 *       body: JSON.stringify({ model: '...', messages: [{role:'system',content:system},{role:'user',content:user}],
 *                              response_format: { type: 'json_object' } }),
 *     });
 *     if (!res.ok) throw new Error(`OpenAI HTTP ${res.status}`);
 *     const json = await res.json();
 *     return parseToRawRecommendations(json); // kembalikan AiRawRecommendation[]
 *   }
 * }
 * ========================================================================== */
