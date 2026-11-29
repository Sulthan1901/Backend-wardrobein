import type { SupabaseClient } from '@supabase/supabase-js';
import type { AturanWarnaRow, ClosetItem } from '../types/wardrobe.types';
import { AppError } from '../middlewares/error.middleware';

/** Index aturan: key "atasan|bawahan" (lowercase) -> skor keserasian (0..1). */
export type RuleIndex = Map<string, number>;

export const norm = (s: string | null | undefined) => (s ?? '').trim().toLowerCase();
const ruleKey = (atasan: string, bawahan: string) => `${norm(atasan)}|${norm(bawahan)}`;

/** Tone aktif = bukan NULL dan bukan 'None' (Requirement 7.3). */
export function isToneActive(namaTone: string | null | undefined): boolean {
  return !!namaTone && norm(namaTone) !== 'none';
}

export function buildRuleIndex(rows: AturanWarnaRow[]): RuleIndex {
  const idx: RuleIndex = new Map();
  for (const r of rows) {
    const key = ruleKey(r.kelompok_warna_atasan, r.kelompok_warna_bawahan);
    const skor = Number(r.skor_keserasian);
    const prev = idx.get(key);
    if (prev === undefined || skor > prev) idx.set(key, skor);
  }
  return idx;
}

/** Muat aturan_warna aktif (status = true) untuk satu tone. Data referensi — dapat diubah tanpa deploy (Req 7.6). */
export async function fetchRuleIndex(db: SupabaseClient, idTone: number): Promise<RuleIndex> {
  const { data, error } = await db
    .from('aturan_warna')
    .select('id_aturan,id_tone,kelompok_warna_atasan,kelompok_warna_bawahan,skor_keserasian,status')
    .eq('id_tone', idTone)
    .eq('status', true);
  if (error) {
    console.error('[colorEngine] gagal memuat aturan_warna:', error.message);
    throw new AppError(500, 'Gagal memuat aturan warna.', 'DB_ERROR');
  }
  return buildRuleIndex((data ?? []) as AturanWarnaRow[]);
}

export function scorePair(index: RuleIndex, kelompokAtasan: string, kelompokBawahan: string): number | null {
  const s = index.get(ruleKey(kelompokAtasan, kelompokBawahan));
  return s === undefined ? null : s;
}

export interface CandidatePair {
  atasan: ClosetItem;
  bawahan: ClosetItem;
  skor: number | null;
}

function shuffle<T>(arr: T[]): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * Bangun kandidat pasangan.
 * - index != null  : hanya pasangan yang punya aturan aktif (lolos filter harmoni), urut skor menurun.
 * - index == null  : tone None/NULL -> tanpa filter warna; pasangan diacak lalu dibatasi `max`.
 */
export function buildCandidatePairs(
  atasan: ClosetItem[],
  bawahan: ClosetItem[],
  index: RuleIndex | null,
  max: number,
): CandidatePair[] {
  const pairs: CandidatePair[] = [];
  for (const a of atasan) {
    for (const b of bawahan) {
      if (index) {
        const skor = scorePair(index, a.kelompok_warna, b.kelompok_warna);
        if (skor !== null) pairs.push({ atasan: a, bawahan: b, skor });
      } else {
        pairs.push({ atasan: a, bawahan: b, skor: null });
      }
    }
  }
  if (index) return pairs.sort((x, y) => (y.skor ?? 0) - (x.skor ?? 0)).slice(0, max);
  return shuffle(pairs).slice(0, max);
}

/** Indikator kesesuaian (Manual Studio / UI). Ambang batas bersifat heuristik — sesuaikan dengan data aturan Anda. */
export function labelKeserasian(skor: number | null): 'Serasi' | 'Cukup Serasi' | 'Kontras' | null {
  if (skor === null) return null;
  if (skor >= 0.8) return 'Serasi';
  if (skor >= 0.5) return 'Cukup Serasi';
  return 'Kontras';
}

/**
 * Pemetaan HEX -> kelompok warna baku (Requirement 7.7). Heuristik berbasis HSL.
 * PENTING: nilai keluaran ('netral' | 'hangat' | 'dingin') harus sama dengan isi
 * kelompok_warna_atasan/bawahan pada tabel aturan_warna. Ubah di sini bila seed Anda berbeda.
 */
export function mapHexToColorGroup(hex: string): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return 'netral';
  const n = parseInt(m[1], 16);
  const r = ((n >> 16) & 255) / 255;
  const g = ((n >> 8) & 255) / 255;
  const b = (n & 255) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  const l = (max + min) / 2;
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  let h = 0;
  if (d !== 0) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h = (h * 60 + 360) % 360;
  }
  if (s < 0.15 || l > 0.9 || l < 0.12) return 'netral'; // hitam/putih/abu/krem pucat
  if (h < 70 || h >= 330) return 'hangat'; // merah, oranye, kuning, magenta-merah
  if (h < 160) return 'netral'; // hijau/olive/sage dianggap earth-tone netral
  return 'dingin'; // cyan, biru, ungu
}
