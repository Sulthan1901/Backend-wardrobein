import type { SupabaseClient } from '@supabase/supabase-js';

export type Tipe = 'atasan' | 'bawahan';
export type PakaianStatus = 'closet' | 'dipakai';
export type RiwayatStatus = 'dipakai' | 'selesai';

export interface AuthContext {
  authId: string; // auth.users.id (uuid)
  idUser: number; // public.users.id_user (hasil RPC current_app_user_id)
  accessToken: string;
  db: SupabaseClient; // client user (RLS aktif)
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      auth?: AuthContext;
    }
  }
}

export interface AturanWarnaRow {
  id_aturan: number;
  id_tone: number;
  kelompok_warna_atasan: string;
  kelompok_warna_bawahan: string;
  skor_keserasian: number | string;
  status: boolean;
}

/** Item pakaian berstatus closet, sudah diratakan dengan tipe kategori. */
export interface ClosetItem {
  id_pakaian: number;
  id_kategori: number;
  id_style: number | null;
  nama_item: string;
  warna_dominan: string;
  kelompok_warna: string;
  url_foto: string;
  status: PakaianStatus;
  tipe: Tipe;
  style_nama: string | null;
}

export interface UserTone {
  id_tone: number | null;
  nama_tone: string | null;
}
