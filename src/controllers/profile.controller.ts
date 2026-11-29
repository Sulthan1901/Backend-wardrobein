import { z } from 'zod';
import { AppError, asyncHandler } from '../middlewares/error.middleware';
import * as authService from '../services/auth.service';

const patchSchema = z
  .object({
    nama_profil: z.string().trim().min(1).max(100).optional(),
    id_tone: z.number().int().positive().nullable().optional(), // NULL atau id (Cool/Neutral/Warm/None)
    id_style_default: z.number().int().positive().nullable().optional(),
    notifikasi_pengingat: z.boolean().optional(),
  })
  .strict();

export const getProfile = asyncHandler(async (req, res) => {
  const data = await authService.getProfile(req.auth!);
  res.json({ success: true, data });
});

export const patchProfile = asyncHandler(async (req, res) => {
  const body = patchSchema.parse(req.body);
  if (Object.keys(body).length === 0) {
    throw new AppError(400, 'Tidak ada field yang diperbarui.', 'EMPTY_PATCH');
  }
  const data = await authService.updateProfile(req.auth!, body);
  res.json({ success: true, message: 'Profil diperbarui.', data });
});
