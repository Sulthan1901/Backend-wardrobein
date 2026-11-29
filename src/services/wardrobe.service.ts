import type { SupabaseClient } from '@supabase/supabase-js';
import { env } from '../config/env';
import { supabaseAdmin } from '../config/supabase';
import { AppError } from '../middlewares/error.middleware';
import type { AuthContext, ClosetItem, UserTone } from '../types/wardrobe.types';
import { RuleIndex, mapHexToColorGroup, scorePair } from './colorEngine.service';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

/** PostgREST mengembalikan relasi many-to-one sebagai objek (atau array pada beberapa versi). */
export const one = <T = Row>(v: unknown): T | null => (Array.isArray(v) ? ((v[0] as T) ?? null) : ((v as T) ?? null));

export function dbError(error: { code?: string; message: string }, fallbackMsg: string): never {
  switch (error.code) {
    case '23503':
      throw new AppError(400, 'Referensi data tidak valid (kategori/style/tone tidak ditemukan).', 'INVALID_REFERENCE');
    case '23505':
      throw new AppError(409, 'Data duplikat.', 'CONFLICT');
    case '23514':
      throw new AppError(400, 'Nilai melanggar aturan data.', 'CONSTRAINT_VIOLATION');
    default:
      console.error('[db]', error.code, error.message);
      throw new AppError(500, fallbackMsg, 'DB_ERROR');
  }
}

// ------------------------------- Storage -----------------------------------

/**
 * Batch signed URL (default 900 detik). Dipanggil dengan client admin KARENA kepemilikan path
 * sudah diverifikasi lewat query ber-RLS sebelumnya (path berasal dari baris milik user).
 */
export async function signPhotoUrls(paths: Array<string | null | undefined>): Promise<Map<string, string>> {
  const unique = [...new Set(paths.filter((p): p is string => !!p))];
  const result = new Map<string, string>();
  if (!unique.length) return result;

  const { data, error } = await supabaseAdmin.storage
    .from(env.STORAGE_BUCKET)
    .createSignedUrls(unique, env.SIGNED_URL_TTL_SECONDS);
  if (error) {
    console.error('[storage] createSignedUrls gagal:', error.message);
    throw new AppError(502, 'Gagal membuat URL foto.', 'STORAGE_ERROR');
  }
  for (const d of data ?? []) {
    if (d.path && d.signedUrl && !d.error) result.set(d.path, d.signedUrl);
  }
  return result;
}

const ALLOWED_EXT = /\.(jpe?g|png|webp)$/i;

/** Path baru wajib berada di folder milik user: "<id_user>/..." atau "<auth_id>/..." (cegah IDOR storage). */
function assertOwnedPhotoPath(path: string, auth: AuthContext) {
  const invalid =
    path.length > 500 ||
    path.startsWith('/') ||
    path.includes('..') ||
    path.includes('\\') ||
    !ALLOWED_EXT.test(path);
  const owned = path.startsWith(`${auth.idUser}/`) || path.startsWith(`${auth.authId}/`);
  if (invalid || !owned) {
    throw new AppError(400, 'Path foto tidak valid atau bukan milik Anda.', 'INVALID_PHOTO_PATH');
  }
}

async function assertObjectExists(path: string) {
  const { error } = await supabaseAdmin.storage.from(env.STORAGE_BUCKET).createSignedUrl(path, 30);
  if (error) throw new AppError(400, 'Berkas foto baru tidak ditemukan di storage.', 'PHOTO_NOT_FOUND');
}

async function removeObjectQuiet(path: string) {
  const { error } = await supabaseAdmin.storage.from(env.STORAGE_BUCKET).remove([path]);
  if (error) console.error('[storage] gagal menghapus berkas:', error.message);
}

// ------------------------------ Pakaian ------------------------------------

export interface UpdatePakaianInput {
  nama_item?: string;
  id_kategori?: number;
  id_style?: number | null;
  warna_dominan?: string;
  kelompok_warna?: string;
  catatan?: string | null;
  new_url_foto?: string;
}

export async function updatePakaian(auth: AuthContext, idPakaian: number, input: UpdatePakaianInput) {
  const { db, idUser } = auth;

  const { data: existing, error: findErr } = await db
    .from('pakaian')
    .select('id_pakaian,url_foto')
    .eq('id_pakaian', idPakaian)
    .eq('id_user', idUser)
    .maybeSingle();
  if (findErr) dbError(findErr, 'Gagal membaca data pakaian.');
  if (!existing) throw new AppError(404, 'Pakaian tidak ditemukan.', 'NOT_FOUND');

  const patch: Row = { waktu_diperbarui: new Date().toISOString() };
  const { new_url_foto, ...attrs } = input;
  Object.assign(patch, attrs);

  // Warna berubah tanpa kelompok -> petakan otomatis (Req 7.7)
  if (attrs.warna_dominan && !attrs.kelompok_warna) {
    patch.kelompok_warna = mapHexToColorGroup(attrs.warna_dominan);
  }

  const oldPath: string = existing.url_foto;
  let swapPhoto = false;
  if (new_url_foto && new_url_foto !== oldPath) {
    assertOwnedPhotoPath(new_url_foto, auth);
    await assertObjectExists(new_url_foto);
    patch.url_foto = new_url_foto;
    swapPhoto = true;
  }

  const { data: updated, error: updErr } = await db
    .from('pakaian')
    .update(patch)
    .eq('id_pakaian', idPakaian)
    .eq('id_user', idUser)
    .select('id_pakaian,id_user,id_kategori,id_style,nama_item,warna_dominan,kelompok_warna,url_foto,catatan,status,waktu_diperbarui')
    .maybeSingle();

  if (updErr || !updated) {
    // DB gagal -> berkas baru yatim, bersihkan (best effort)
    if (swapPhoto && new_url_foto) await removeObjectQuiet(new_url_foto);
    if (updErr) dbError(updErr, 'Gagal memperbarui pakaian.');
    throw new AppError(404, 'Pakaian tidak ditemukan.', 'NOT_FOUND');
  }

  // DB sukses -> hapus berkas lama agar tidak yatim
  if (swapPhoto && oldPath) await removeObjectQuiet(oldPath);

  const signed = await signPhotoUrls([updated.url_foto]);
  return { ...updated, signed_url: signed.get(updated.url_foto) ?? null, signed_url_expires_in: env.SIGNED_URL_TTL_SECONDS };
}

// ------------------------- Data untuk AI Recommend -------------------------

export async function getClosetItems(db: SupabaseClient, idUser: number): Promise<ClosetItem[]> {
  const { data, error } = await db
    .from('pakaian')
    .select(
      'id_pakaian,id_kategori,id_style,nama_item,warna_dominan,kelompok_warna,url_foto,status,kategori!inner(tipe),style(nama_style)',
    )
    .eq('id_user', idUser)
    .eq('status', 'closet');
  if (error) dbError(error, 'Gagal membaca isi lemari.');

  const items: ClosetItem[] = [];
  for (const r of (data ?? []) as Row[]) {
    const tipe = one<Row>(r.kategori)?.tipe;
    if (tipe !== 'atasan' && tipe !== 'bawahan') continue;
    items.push({
      id_pakaian: Number(r.id_pakaian),
      id_kategori: r.id_kategori,
      id_style: r.id_style ?? null,
      nama_item: r.nama_item,
      warna_dominan: r.warna_dominan,
      kelompok_warna: r.kelompok_warna,
      url_foto: r.url_foto,
      status: r.status,
      tipe,
      style_nama: one<Row>(r.style)?.nama_style ?? null,
    });
  }
  return items;
}

/** Principle of least privilege: hanya id_tone & nama_tone (DSD 3.7.4). */
export async function getUserTone(db: SupabaseClient, idUser: number): Promise<UserTone> {
  const { data, error } = await db
    .from('users')
    .select('id_tone,tone_warna(nama_tone)')
    .eq('id_user', idUser)
    .maybeSingle();
  if (error) dbError(error, 'Gagal membaca preferensi tone.');
  if (!data) throw new AppError(404, 'Profil tidak ditemukan.', 'NOT_FOUND');
  return { id_tone: data.id_tone ?? null, nama_tone: one<Row>(data.tone_warna)?.nama_tone ?? null };
}

export async function getStyle(db: SupabaseClient, idStyle: number) {
  const { data, error } = await db.from('style').select('id_style,nama_style').eq('id_style', idStyle).maybeSingle();
  if (error) dbError(error, 'Gagal membaca style.');
  if (!data) throw new AppError(400, 'Style tidak ditemukan.', 'INVALID_STYLE');
  return data as { id_style: number; nama_style: string };
}

// --------------------------- Guardrail output AI ---------------------------

export interface ValidatedRecommendation {
  atasan: ClosetItem;
  bawahan: ClosetItem;
  skor: number | null;
  alasan: string;
}

const MAX_ALASAN = 300;

/**
 * Guardrail (DSD 5.5 / Req 6.5):
 *  - id harus integer & ada di closet aktif milik user (peta atasan/bawahan dibangun dari query ber-RLS)
 *  - atasan harus bertipe 'atasan', bawahan bertipe 'bawahan'
 *  - pasangan tidak boleh duplikat
 *  - bila tone aktif: filter ulang dengan aturan_warna & urutkan skor menurun
 *  - maksimal `max` kombinasi
 */
export function validateAiOutput(
  raw: unknown,
  opts: { atasan: Map<number, ClosetItem>; bawahan: Map<number, ClosetItem>; index: RuleIndex | null; max: number },
): { valid: ValidatedRecommendation[]; rejected: number } {
  if (!Array.isArray(raw)) return { valid: [], rejected: 0 };

  const seen = new Set<string>();
  const valid: ValidatedRecommendation[] = [];
  let rejected = 0;

  for (const entry of raw as Row[]) {
    const idA = Number(entry?.id_pakaian_atasan);
    const idB = Number(entry?.id_pakaian_bawahan);
    const a = Number.isInteger(idA) ? opts.atasan.get(idA) : undefined;
    const b = Number.isInteger(idB) ? opts.bawahan.get(idB) : undefined;
    if (!a || !b) {
      rejected++;
      continue;
    }
    const key = `${idA}-${idB}`;
    if (seen.has(key)) {
      rejected++;
      continue;
    }
    let skor: number | null = null;
    if (opts.index) {
      skor = scorePair(opts.index, a.kelompok_warna, b.kelompok_warna);
      if (skor === null) {
        rejected++;
        continue;
      }
    }
    seen.add(key);
    const alasanAi = typeof entry?.alasan === 'string' ? entry.alasan.replace(/[\u0000-\u001f]/g, ' ').trim() : '';
    valid.push({
      atasan: a,
      bawahan: b,
      skor,
      alasan: alasanAi
        ? alasanAi.slice(0, MAX_ALASAN)
        : `${a.nama_item} dipadukan dengan ${b.nama_item}${skor !== null ? ` (skor keserasian ${skor.toFixed(2)})` : ''}.`,
    });
  }

  if (opts.index) valid.sort((x, y) => (y.skor ?? 0) - (x.skor ?? 0));
  return { valid: valid.slice(0, opts.max), rejected };
}

// --------------------------- Riwayat pemakaian -----------------------------

export async function getHistory(
  auth: AuthContext,
  opts: { status?: 'dipakai' | 'selesai'; page: number; limit: number },
) {
  const from = (opts.page - 1) * opts.limit;
  let q = auth.db
    .from('riwayat_pemakaian')
    .select(
      'id_riwayat,tanggal_pakai,tanggal_kembali,status,outfit(id_outfit,nama_outfit,sumber,skor_keserasian_warna,outfit_item(id_outfit_item,posisi,pakaian(id_pakaian,nama_item,warna_dominan,kelompok_warna,url_foto,status)))',
    )
    .eq('id_user', auth.idUser)
    .order('tanggal_pakai', { ascending: false })
    .range(from, from + opts.limit - 1);
  if (opts.status) q = q.eq('status', opts.status);

  const { data, error } = await q;
  if (error) dbError(error, 'Gagal membaca riwayat pemakaian.');
  const rows = (data ?? []) as Row[];

  const paths: string[] = [];
  for (const r of rows)
    for (const oi of one<Row>(r.outfit)?.outfit_item ?? []) {
      const p = one<Row>(oi.pakaian)?.url_foto;
      if (p) paths.push(p);
    }
  const signed = await signPhotoUrls(paths);

  const toItem = (oi: Row | undefined) => {
    const p = oi ? one<Row>(oi.pakaian) : null;
    return p ? { ...p, signed_url: signed.get(p.url_foto) ?? null } : null;
  };

  const items = rows.map((r) => {
    const o = one<Row>(r.outfit);
    const oitems: Row[] = o?.outfit_item ?? [];
    return {
      id_riwayat: r.id_riwayat,
      status: r.status,
      tanggal_pakai: r.tanggal_pakai,
      tanggal_kembali: r.tanggal_kembali,
      can_return: r.status === 'dipakai', // tombol "Kembalikan" -> RPC return_outfit_insert
      outfit: o && {
        id_outfit: o.id_outfit,
        nama_outfit: o.nama_outfit,
        sumber: o.sumber,
        skor_keserasian_warna: o.skor_keserasian_warna,
        atasan: toItem(oitems.find((x) => x.posisi === 'atasan')),
        bawahan: toItem(oitems.find((x) => x.posisi === 'bawahan')),
      },
    };
  });
  return { items, signed_url_expires_in: env.SIGNED_URL_TTL_SECONDS };
}

// ------------------------------ Reminder -----------------------------------

export async function getWearingReminders(days = 3) {
  const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
  const { data, error } = await supabaseAdmin
    .from('riwayat_pemakaian')
    .select(
      'id_riwayat,tanggal_pakai,status,users!inner(id_user,username,email,nama_profil,notifikasi_pengingat,status_akun),outfit(id_outfit,nama_outfit,outfit_item(posisi,pakaian(id_pakaian,nama_item,status)))',
    )
    .eq('status', 'dipakai')
    .lte('tanggal_pakai', cutoff)
    .eq('users.notifikasi_pengingat', true)
    .eq('users.status_akun', 'aktif')
    .order('tanggal_pakai', { ascending: true });
  if (error) dbError(error, 'Gagal membaca data pengingat.');

  const byUser = new Map<number, Row>();
  for (const r of (data ?? []) as Row[]) {
    const u = one<Row>(r.users);
    if (!u) continue;
    const o = one<Row>(r.outfit);
    const hari = Math.floor((Date.now() - new Date(r.tanggal_pakai).getTime()) / 86_400_000);
    const entry = byUser.get(u.id_user) ?? {
      user: { id_user: u.id_user, username: u.username, email: u.email, nama_profil: u.nama_profil },
      belum_dikembalikan: [] as Row[],
    };
    entry.belum_dikembalikan.push({
      id_riwayat: r.id_riwayat,
      nama_outfit: o?.nama_outfit ?? null,
      tanggal_pakai: r.tanggal_pakai,
      hari_dipakai: hari,
      items: (o?.outfit_item ?? []).map((oi: Row) => ({
        posisi: oi.posisi,
        nama_item: one<Row>(oi.pakaian)?.nama_item ?? null,
      })),
    });
    byUser.set(u.id_user, entry);
  }
  return { generated_at: new Date().toISOString(), threshold_days: days, total_users: byUser.size, users: [...byUser.values()] };
}
