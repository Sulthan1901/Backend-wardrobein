import { z } from 'zod';
import { asyncHandler } from '../middlewares/error.middleware';
import * as authService from '../services/auth.service';

const registerSchema = z.object({
  username: z.string().trim().min(3, 'Username minimal 3 karakter.').max(50, 'Username maksimal 50 karakter.'),
  email: z.string().trim().email('Format email tidak valid.').max(255),
  password: z
    .string()
    .min(8, 'Kata sandi minimal 8 karakter.')
    .max(72, 'Kata sandi maksimal 72 karakter.')
    .regex(/[^A-Za-z0-9\s]/, 'Kata sandi wajib mengandung minimal 1 simbol (!@#$%^&* dll).'),
});

const loginSchema = z.object({
  email: z.string().trim().email('Format email tidak valid.'),
  password: z.string().min(1, 'Kata sandi wajib diisi.'),
});

const logoutSchema = z.object({ refresh_token: z.string().min(1).optional() });

export const register = asyncHandler(async (req, res) => {
  const body = registerSchema.parse(req.body);
  const user = await authService.register(body);
  res.status(201).json({ success: true, message: 'Registrasi berhasil.', data: user });
});

export const login = asyncHandler(async (req, res) => {
  const body = loginSchema.parse(req.body);
  const data = await authService.login(body, req.headers['user-agent']);
  res.json({ success: true, message: 'Login berhasil.', data });
});

export const logout = asyncHandler(async (req, res) => {
  const body = logoutSchema.parse(req.body ?? {});
  await authService.logout(req.auth!, body.refresh_token);
  res.json({ success: true, message: 'Logout berhasil.' });
});
