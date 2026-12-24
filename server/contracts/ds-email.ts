export interface DsEmailStatus {
  userId: string;
  context: string;
  verified: { email: string; verifiedAt: string } | null;
  challenge: {
    id: string;
    email: string;
    expiresAt: number;
    attemptsLeft: number;
    state: "sending" | "pending" | "expired" | "exhausted";
  } | null;
  serverTime: number;
  resendAt: number;
}
