import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { requireAuth } from '../middlewares/auth.middleware';
import * as auth from '../controllers/auth.controller';
import * as profile from '../controllers/profile.controller';
import * as wardrobe from '../controllers/wardrobe.controller';
import * as outfit from '../controllers/outfit.controller';
import * as jobs from '../controllers/jobs.controller';

const router = Router();

const authLimiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: 50,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, code: 'RATE_LIMITED', message: 'Terlalu banyak permintaan, coba lagi nanti.' },
});
const aiLimiter = rateLimit({
  windowMs: 60_000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, code: 'RATE_LIMITED', message: 'Terlalu banyak permintaan rekomendasi, coba lagi sebentar.' },
});

// A. Auth
router.post('/auth/register', authLimiter, auth.register);
router.post('/auth/login', authLimiter, auth.login);
router.post('/auth/logout', requireAuth, auth.logout);

// B. Profil
router.get('/profile', requireAuth, profile.getProfile);
router.patch('/profile', requireAuth, profile.patchProfile);

// C. Katalog & riwayat
router.patch('/wardrobe/:id_pakaian', requireAuth, wardrobe.patchPakaian);
router.get('/outfits/history', requireAuth, outfit.history);

// D. AI Mix & Match
router.post('/outfits/ai-recommend', requireAuth, aiLimiter, outfit.aiRecommend);

// E. Cron
router.get('/jobs/wearing-reminders', jobs.requireCronSecret, jobs.wearingReminders);

export default router;
