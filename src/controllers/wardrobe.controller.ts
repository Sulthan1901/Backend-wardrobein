import { z } from 'zod';
import { AppError, asyncHandler } from '../middlewares/error.middleware';
import * as wardrobeService from '../services/wardrobe.service';

const idParam = z.coerce.number().int().positive();

const patchSchema = z
  .object({
    nama_item: z.string().trim().min(1).max(100).optional(),
    id_kategori: z.number().int().positive().optional(),
    id_style: z.number().int().positive().nullable().optional(),
    warna_dominan: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/, 'warna_dominan harus berupa HEX 6 digit, mis. #A1B2C3.')
      .optional(),
    kelompok_warna: z.string().trim().min(1).max(30).optional(),
    catatan: z.string().max(255).nullable().optional(),
    /** Object key baru di bucket wardrobe-media (sudah dikompresi <= 500 KB di klien). */
    new_url_foto: z.string().trim().min(1).max(500).optional(),
  })
  .strict();

export const patchPakaian = asyncHandler(async (req, res) => {
  const id = idParam.parse(req.params.id_pakaian);
  const body = patchSchema.parse(req.body);
  if (Object.keys(body).length === 0) throw new AppError(400, 'Tidak ada field yang diperbarui.', 'EMPTY_PATCH');
  const data = await wardrobeService.updatePakaian(req.auth!, id, body);
  res.json({ success: true, message: 'Pakaian berhasil diperbarui.', data });
});
