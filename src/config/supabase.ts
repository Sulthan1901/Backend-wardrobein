import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { env } from './env';

const baseOptions = {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
} as const;

/**
 * Client ADMIN (service role) — melewati RLS.
 * HANYA untuk: cek/ubah failed_login_count & locked_until, cron reminder,
 * operasi Storage (signed URL / hapus file) setelah kepemilikan diverifikasi lewat client user,
 * dan pengelolaan sesi/akun di Supabase Auth.
 */
export const supabaseAdmin: SupabaseClient = createClient(
  env.SUPABASE_URL,
  env.SUPABASE_SERVICE_ROLE_KEY,
  baseOptions,
);

/** Client anon baru per pemanggilan (agar state sesi signIn tidak bocor antar request). */
export function createAnonClient(): SupabaseClient {
  return createClient(env.SUPABASE_URL, env.SUPABASE_ANON_KEY, baseOptions);
}

/** Client terautentikasi atas nama user: seluruh query tunduk pada RLS. */
export function createUserClient(accessToken: string): SupabaseClient {
  return createClient(env.SUPABASE_URL, env.SUPABASE_ANON_KEY, {
    ...baseOptions,
    global: { headers: { Authorization: `Bearer ${accessToken}` } },
  });
}
