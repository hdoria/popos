// What Chrome says is unknown until read through here.
export const record = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v))
    : {};

export const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

export const text = (v: unknown): string => (typeof v === "string" ? v : "");

export const number = (v: unknown): number =>
  typeof v === "number" && Number.isFinite(v) ? v : 0;
