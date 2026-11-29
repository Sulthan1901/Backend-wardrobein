import { timingSafeEqual } from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import { env } from '../config/env';
import { AppError, asyncHandler } from '../middlewares/error.middleware';
import { getWearingReminders } from '../services/wardrobe.service';

/** Proteksi header x-cron-secret (perbandingan constant-time). */
export function requireCronSecret(req: Request, _res: Response, next: NextFunction) {
  if (!env.CRON_SECRET) return next(new AppError(503, 'CRON_SECRET belum dikonfigurasi.', 'CRON_DISABLED'));
  const provided = Buffer.from(String(req.headers['x-cron-secret'] ?? ''));
  const expected = Buffer.from(env.CRON_SECRET);
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    return next(new AppError(401, 'Akses ditolak.', 'UNAUTHORIZED'));
  }
  next();
}

export const wearingReminders = asyncHandler(async (_req, res) => {
  const data = await getWearingReminders(3);
  res.json({ success: true, data });
});
