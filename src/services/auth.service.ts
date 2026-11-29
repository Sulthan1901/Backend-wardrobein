import { createHash } from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { env } from '../config/env';
import { createAnonClient, supabaseAdmin } from '../config/supabase';
import { AppError } from '../middlewares/error.middleware';
import type { AuthContext } from '../types/wardrobe.types';
import { dbError, signPhotoUrls } from './wardrobe.service';

const MAX_FAILED = 5;
const WINDOW_MS = 15 * 60_000;
const LOCK_MS = 15 * 60_000;

/**
 * Konstanta status refresh_token. SESUAIKAN dengan CHECK constraint tabel Anda
 * (spesifikasi hanya menyebut 'revoked').
 */
const REFRESH_ACTIVE = 'active';
const REFRESH_REVOKED = 'revoked';

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/** Kolom TIMESTAMP tanpa zona waktu dikembalikan tanpa 'Z' -> anggap UTC. */
function parseDbTime(s: string | null | undefined): Date | null {
  if (!s) return null;
  return new Date(/([zZ]|[+-]\d{2}:?\d{2})$/.test(s) ? s : `${s}Z`);
}

const PROFILE_SELECT =
  'id_user,username,email,nama_profil,foto_profil_url,id_tone,id_style_default,notifikasi_pengingat,status_akun,waktu_dibuat,waktu_diperbarui,' +
  'tone_warna(id_tone,nama_tone,deskripsi),style:style!id_style_default(id_style,nama_style,deskripsi)';

// -------------------------------- Register ---------------------------------

export async function register(input: { username: string; email: string; password: string }) {
  const email = input.email.trim().toLowerCase();

  const { data: taken, error: takenErr } = await supabaseAdmin
    .from('users')
    .select('id_user')
    .eq('username', input.username)
    .maybeSingle();
  if (takenErr) dbError(takenErr, 'Gagal memeriksa username.');
  if (taken) throw new AppError(409, 'Nama atau email sudah digunakan.', 'CONFLICT');

  const { data, error } = await supabaseAdmin.auth.admin.createUser({
    email,
    password: input.password,
    email_confirm: env.AUTO_CONFIRM_EMAIL,
    user_metadata: { username: input.username }, // dibaca trigger untuk mengisi public.users
  });
  if (error || !data.user) {
    if (error?.code === 'email_exists' || /already|registered|exists/i.test(error?.message ?? '')) {
      throw new AppError(409, 'Nama atau email sudah digunakan.', 'CONFLICT');
    }
    if (error?.code === 'weak_password') throw new AppError(400, 'Kata sandi tidak memenuhi syarat.', 'WEAK_PASSWORD');
    console.error('[register] createUser gagal:', error?.message);
    throw new AppError(500, 'Registrasi gagal.', 'REGISTER_FAILED');
  }

  // Pastikan trigger sudah membuat baris public.users; jika tidak, rollback akun auth.
  const { data: row } = await supabaseAdmin.from('users').select('id_user').eq('auth_id', data.user.id).maybeSingle();
  if (!row) {
    await supabaseAdmin.auth.admin.deleteUser(data.user.id);
    console.error('[register] trigger public.users tidak membuat baris; akun auth di-rollback.');
    throw new AppError(500, 'Registrasi gagal.', 'REGISTER_FAILED');
  }

  return { id_user: row.id_user, username: input.username, email };
}

// --------------------------------- Login -----------------------------------

export async function login(input: { email: string; password: string }, userAgent?: string) {
  const email = input.email.trim().toLowerCase();
  const now = new Date();

  const { data: u, error: findErr } = await supabaseAdmin
    .from('users')
    .select('id_user,failed_login_count,locked_until,status_akun,waktu_diperbarui')
    .eq('email', email)
    .maybeSingle();
  if (findErr) dbError(findErr, 'Gagal memproses login.');

  // Email tak dikenal: pesan generik (cegah user enumeration)
  if (!u) throw new AppError(401, 'Email atau password salah.', 'INVALID_CREDENTIALS');

  // 1) Cek lockout SEBELUM verifikasi password
  const lockedUntil = parseDbTime(u.locked_until);
  if (lockedUntil && lockedUntil > now) {
    const menit = Math.max(1, Math.ceil((lockedUntil.getTime() - now.getTime()) / 60_000));
    throw new AppError(423, `Akun terkunci sementara. Coba lagi dalam ${menit} menit.`, 'ACCOUNT_LOCKED', {
      retry_after_minutes: menit,
      locked_until: lockedUntil.toISOString(),
    });
  }
  if (u.status_akun && u.status_akun !== 'aktif') {
    throw new AppError(403, 'Akun tidak aktif.', 'ACCOUNT_INACTIVE');
  }

  // 2) Verifikasi password via Supabase Auth
  const { data: auth, error: authErr } = await createAnonClient().auth.signInWithPassword({
    email,
    password: input.password,
  });

  if (authErr || !auth.session) {
    // Jendela 15 menit: reset hitungan bila kunci sudah kedaluwarsa atau kegagalan terakhir > 15 menit lalu.
    // (waktu_diperbarui dipakai sebagai penanda kegagalan terakhir karena skema tidak memiliki kolom khusus.)
    const lockExpired = !!lockedUntil && lockedUntil <= now;
    const lastFail = parseDbTime(u.waktu_diperbarui);
    let count: number = u.failed_login_count ?? 0;
    if (lockExpired || (count > 0 && (!lastFail || now.getTime() - lastFail.getTime() > WINDOW_MS))) count = 0;
    count += 1;

    const patch: Record<string, unknown> = { failed_login_count: count, waktu_diperbarui: now.toISOString() };
    const nowLocked = count >= MAX_FAILED;
    if (nowLocked) patch.locked_until = new Date(now.getTime() + LOCK_MS).toISOString();
    else if (lockExpired) patch.locked_until = null;

    const { error: updErr } = await supabaseAdmin.from('users').update(patch).eq('id_user', u.id_user);
    if (updErr) console.error('[login] gagal memperbarui failed_login_count:', updErr.message);

    if (nowLocked) {
      throw new AppError(423, 'Terlalu banyak percobaan gagal. Akun dikunci selama 15 menit.', 'ACCOUNT_LOCKED', {
        retry_after_minutes: 15,
      });
    }
    throw new AppError(401, 'Email atau password salah.', 'INVALID_CREDENTIALS');
  }

  // 3) Sukses: reset counter & catat sesi
  const { error: resetErr } = await supabaseAdmin
    .from('users')
    .update({ failed_login_count: 0, locked_until: null })
    .eq('id_user', u.id_user);
  if (resetErr) console.error('[login] gagal reset failed_login_count:', resetErr.message);

  const { error: rtErr } = await supabaseAdmin.from('refresh_token').insert({
    id_user: u.id_user,
    token_hash: sha256(auth.session.refresh_token),
    user_agent: (userAgent ?? '').slice(0, 255) || null,
    status: REFRESH_ACTIVE,
    waktu_kedaluwarsa: new Date(Date.now() + env.REFRESH_TOKEN_TTL_DAYS * 86_400_000).toISOString(),
  });
  if (rtErr) console.error('[login] gagal mencatat refresh_token:', rtErr.message);

  const profile = await getProfileByIdUser(supabaseAdmin, u.id_user);
  return {
    token_type: 'bearer',
    access_token: auth.session.access_token,
    refresh_token: auth.session.refresh_token,
    expires_in: auth.session.expires_in,
    expires_at: auth.session.expires_at,
    user: profile,
  };
}

// --------------------------------- Logout ----------------------------------

export async function logout(auth: AuthContext, refreshToken?: string) {
  const now = new Date().toISOString();
  let q = supabaseAdmin
    .from('refresh_token')
    .update({ status: REFRESH_REVOKED })
    .eq('id_user', auth.idUser)
    .eq('status', REFRESH_ACTIVE);
  // Dengan refresh_token -> cabut sesi itu saja; tanpa -> cabut seluruh sesi aktif user.
  if (refreshToken) q = q.eq('token_hash', sha256(refreshToken));
  const { error } = await q;
  if (error) console.error('[logout] gagal merevoke refresh_token:', error.message, now);

  const { error: soErr } = await supabaseAdmin.auth.admin.signOut(auth.accessToken, refreshToken ? 'local' : 'global');
  if (soErr) console.error('[logout] signOut gagal:', soErr.message);
}

// --------------------------------- Profil ----------------------------------

async function getProfileByIdUser(client: SupabaseClient, idUser: number) {
  const { data, error } = await client.from('users').select(PROFILE_SELECT).eq('id_user', idUser).maybeSingle();
  if (error) dbError(error, 'Gagal membaca profil.');
  if (!data) throw new AppError(404, 'Profil tidak ditemukan.', 'NOT_FOUND');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const row = data as any;
  const signed = await signPhotoUrls([row.foto_profil_url]);
  return { ...row, foto_profil_signed_url: row.foto_profil_url ? (signed.get(row.foto_profil_url) ?? null) : null };
}

export const getProfile = (auth: AuthContext) => getProfileByIdUser(auth.db, auth.idUser);

export async function updateProfile(
  auth: AuthContext,
  input: { nama_profil?: string; id_tone?: number | null; id_style_default?: number | null; notifikasi_pengingat?: boolean },
) {
  const { error } = await auth.db
    .from('users')
    .update({ ...input, waktu_diperbarui: new Date().toISOString() })
    .eq('id_user', auth.idUser);
  if (error) dbError(error, 'Gagal memperbarui profil.');
  return getProfileByIdUser(auth.db, auth.idUser);
}
