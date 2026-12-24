export const abuseReportPath = "/api/abuse-reports";
export const abuseReportMaxLength = 1000;

export interface AbuseReport {
  id: string;
  reporterId: string | null;
  description: string;
  createdAt: number;
  resolvedAt: number | null;
  resolvedBy: string | null;
}

export interface AbuseReportPage {
  reports: AbuseReport[];
  hasMore: boolean;
}
