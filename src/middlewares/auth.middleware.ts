import { supabaseAdmin, createUserClient } from '../config/supabase';
import { AppError, asyncHandler } from './error.middleware';

/**
 * Validasi JWT Supabase pada setiap endpoint pengguna.
 * id_user SELALU diambil dari token (RPC current_app_user_id), bukan dari parameter klien (anti-IDOR).
 */
export const requireAuth = asyncHandler(async (req, _res, next) => {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    throw new AppError(401, 'Token autentikasi tidak ditemukan.', 'UNAUTHORIZED');
  }
  const token = header.slice(7).trim();

  const { data, error } = await supabaseAdmin.auth.getUser(token);
  if (error || !data.user) {
    throw new AppError(401, 'Token tidak valid atau telah kedaluwarsa.', 'UNAUTHORIZED');
  }

  const db = createUserClient(token);
  const { data: idUser, error: rpcErr } = await db.rpc('current_app_user_id');
  if (rpcErr || idUser === null || idUser === undefined) {
    throw new AppError(403, 'Profil pengguna belum tersedia atau akun tidak aktif.', 'PROFILE_NOT_FOUND');
  }

  req.auth = { authId: data.user.id, idUser: Number(idUser), accessToken: token, db };
  next();
});
