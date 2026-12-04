export interface User {
  id: number; email: string | null; password_hash: string | null; full_name: string;
  is_admin: boolean | number; active: boolean | number; created_at: number;
}
export interface Affiliate {
  id: number; user_id: number | null; display_name: string; email: string; active: boolean | number;
  commission_bps: number; encrypted_profile: string; created_at: number;
  [key: string]: any;
}
export interface PortalSession {
  tokenHash: string; csrfToken: string; data: Record<string, any>; userId?: number;
}
declare global {
  namespace Express {
    interface Request { user?: User; affiliate?: Affiliate; portalSession: PortalSession; }
  }
}
