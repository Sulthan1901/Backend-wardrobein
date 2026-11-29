import { z } from 'zod';
import { env } from '../config/env';
import { AppError, asyncHandler } from '../middlewares/error.middleware';
import { AiClosetItem, AiTimeoutError, callAiWithTimeout, getAiProvider } from '../services/aiProvider';
import { buildCandidatePairs, fetchRuleIndex, isToneActive, labelKeserasian } from '../services/colorEngine.service';
import * as wardrobeService from '../services/wardrobe.service';

const MAX_RECOMMENDATIONS = 5;
const MAX_CANDIDATES_TO_AI = 40;

const historyQuery = z.object({
  status: z.enum(['dipakai', 'selesai']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

export const history = asyncHandler(async (req, res) => {
  const q = historyQuery.parse(req.query);
  const data = await wardrobeService.getHistory(req.auth!, q);
  res.json({ success: true, data: { ...data, page: q.page, limit: q.limit } });
});

const aiSchema = z.object({
  id_style: z.number().int().positive().nullable().optional(),
  catatan_acara: z
    .string()
    .max(200)
    .optional()
    .transform((v) => v?.replace(/[\u0000-\u001f]/g, ' ').trim() || undefined),
});

const toAiItem = (i: import('../types/wardrobe.types').ClosetItem): AiClosetItem => ({
  id_pakaian: i.id_pakaian,
  nama_item: i.nama_item,
  warna_dominan: i.warna_dominan,
  kelompok_warna: i.kelompok_warna,
  id_style: i.id_style,
  style_nama: i.style_nama,
  tipe: i.tipe,
});

export const aiRecommend = asyncHandler(async (req, res) => {
  const auth = req.auth!;
  const body = aiSchema.parse(req.body ?? {});

  // 1) Closet aktif -> atasan / bawahan
  const closet = await wardrobeService.getClosetItems(auth.db, auth.idUser);
  const atasan = closet.filter((i) => i.tipe === 'atasan');
  const bawahan = closet.filter((i) => i.tipe === 'bawahan');
  if (!atasan.length || !bawahan.length) {
    throw new AppError(
      400,
      'Anda membutuhkan minimal 1 atasan dan 1 bawahan aktif di lemari untuk mendapatkan rekomendasi AI. Silakan tambahkan pakaian terlebih dahulu.',
      'INSUFFICIENT_CLOSET',
    );
  }

  // 2) Tone + aturan warna -> kandidat yang lolos filter harmoni
  const tone = await wardrobeService.getUserTone(auth.db, auth.idUser);
  const toneActive = isToneActive(tone.nama_tone) && tone.id_tone !== null;
  const index = toneActive ? await fetchRuleIndex(auth.db, tone.id_tone as number) : null;
  const pairs = buildCandidatePairs(atasan, bawahan, index, MAX_CANDIDATES_TO_AI);

  if (toneActive && pairs.length === 0) {
    return res.json({
      success: true,
      data: { recommendations: [], meta: { tone_active: true } },
      message: 'Belum ada kombinasi yang sesuai dengan Color Tone Anda, coba Manual Studio.',
      fallbackToManual: true,
    });
  }

  const style = body.id_style ? await wardrobeService.getStyle(auth.db, body.id_style) : null;

  // 3) Panggil provider AI dengan timeout ketat
  const usedIds = new Set<number>();
  pairs.forEach((p) => {
    usedIds.add(p.atasan.id_pakaian);
    usedIds.add(p.bawahan.id_pakaian);
  });
  const provider = getAiProvider();

  let raw;
  try {
    raw = await callAiWithTimeout(provider, {
      atasan: atasan.filter((i) => usedIds.has(i.id_pakaian)).map(toAiItem),
      bawahan: bawahan.filter((i) => usedIds.has(i.id_pakaian)).map(toAiItem),
      candidatePairs: pairs.map((p) => ({
        id_pakaian_atasan: p.atasan.id_pakaian,
        id_pakaian_bawahan: p.bawahan.id_pakaian,
        skor_keserasian: p.skor,
      })),
      tone: { id_tone: tone.id_tone, nama_tone: tone.nama_tone },
      style,
      catatanAcara: body.catatan_acara,
      maxResults: MAX_RECOMMENDATIONS,
    });
  } catch (err) {
    const timedOut = err instanceof AiTimeoutError;
    console.error(`[ai] provider=${provider.name} ${timedOut ? 'timeout' : 'error'}:`, (err as Error).message);
    return res.status(timedOut ? 504 : 503).json({
      success: false,
      fallbackToManual: true,
      message: 'Layanan AI sedang sibuk, silakan gunakan Manual Studio.',
    });
  }

  // 4) Guardrail
  const { valid, rejected } = wardrobeService.validateAiOutput(raw, {
    atasan: new Map(atasan.map((i) => [i.id_pakaian, i])),
    bawahan: new Map(bawahan.map((i) => [i.id_pakaian, i])),
    index,
    max: MAX_RECOMMENDATIONS,
  });
  if (rejected > 0) console.warn(`[ai] ${rejected} kombinasi ditolak guardrail (provider=${provider.name}).`);

  if (valid.length === 0) {
    return res.json({
      success: true,
      data: { recommendations: [], meta: { provider: provider.name, rejected } },
      message: 'Belum ada kombinasi yang sesuai, coba Manual Studio.',
      fallbackToManual: true,
    });
  }

  // 5) Signed URL (batch, 900 detik)
  const signed = await wardrobeService.signPhotoUrls(valid.flatMap((v) => [v.atasan.url_foto, v.bawahan.url_foto]));
  const shape = (i: (typeof valid)[number]['atasan']) => ({
    id_pakaian: i.id_pakaian,
    nama_item: i.nama_item,
    warna_dominan: i.warna_dominan,
    kelompok_warna: i.kelompok_warna,
    id_style: i.id_style,
    signed_url: signed.get(i.url_foto) ?? null,
  });

  res.json({
    success: true,
    data: {
      recommendations: valid.map((v, idx) => ({
        rank: idx + 1,
        id_pakaian_atasan: v.atasan.id_pakaian,
        id_pakaian_bawahan: v.bawahan.id_pakaian,
        atasan: shape(v.atasan),
        bawahan: shape(v.bawahan),
        skor_keserasian: v.skor,
        label_keserasian: labelKeserasian(v.skor),
        alasan: v.alasan,
      })),
      meta: {
        provider: provider.name,
        tone_active: toneActive,
        signed_url_expires_in: env.SIGNED_URL_TTL_SECONDS,
        rejected,
      },
    },
  });
});
