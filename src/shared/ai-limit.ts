// The month's limit on what AI services may use here, in tokens
// (docs/postgres-reports.md, PostgreSQL's).
export interface MonthlyLimit {
  // Null: no limit. Zero stops every call.
  limit: number | null;
  // What counts toward it so far this month, with or without a limit.
  used: number;
}

export const MAX_AI_LIMIT = 1_000_000_000_000;

export const isAiLimit = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= MAX_AI_LIMIT;
