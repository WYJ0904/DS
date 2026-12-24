export type AdminRole = "admin" | "super_admin";

export interface AdminUser {
  id: string;
  createdAt: string;
  localStatus: "pending" | "active" | "suspended";
  displayName: string | null;
  role: "user" | AdminRole;
  deleted: 0 | 1;
  restriction: "disable" | "enable" | "ban" | "unban" | null;
  revocationsPending: 0 | 1;
}

export interface AdminUserDetails extends AdminUser {
  dsEmail: string | null;
  dsEmailVerifiedAt: string | null;
  issuer: string | null;
}
