import { NextFunction, Request, RequestHandler, Response } from 'express';
import { ZodError } from 'zod';
import { env } from '../config/env';

export class AppError extends Error {
  constructor(
    public status: number,
    message: string,
    public code: string = 'ERROR',
    public details?: unknown,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export const asyncHandler =
  (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>): RequestHandler =>
  (req, res, next) => {
    fn(req, res, next).catch(next);
  };

export function notFound(req: Request, res: Response) {
  res.status(404).json({ success: false, code: 'NOT_FOUND', message: `Rute ${req.method} ${req.path} tidak ditemukan.` });
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction) {
  if (err instanceof ZodError) {
    return res.status(400).json({
      success: false,
      code: 'VALIDATION_ERROR',
      message: 'Input tidak valid.',
      errors: err.issues.map((i) => ({ field: i.path.join('.'), message: i.message })),
    });
  }
  if (err instanceof AppError) {
    return res.status(err.status).json({
      success: false,
      code: err.code,
      message: err.message,
      ...(err.details ? { details: err.details } : {}),
    });
  }
  if ((err as { type?: string })?.type === 'entity.parse.failed') {
    return res.status(400).json({ success: false, code: 'INVALID_JSON', message: 'Body JSON tidak valid.' });
  }
  // Jangan log body/atribut personalisasi (DSD 3.7.4) — cukup pesan & stack.
  const e = err as Error;
  console.error('[error]', e?.message, env.NODE_ENV === 'development' ? e?.stack : '');
  return res.status(500).json({ success: false, code: 'INTERNAL_ERROR', message: 'Terjadi kesalahan pada server.' });
}
