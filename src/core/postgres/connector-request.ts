// What the page asked for about a connector, checked before anything uses it
// (docs/adr/0011). Everything here comes in as unknown.
import { CONNECTION_LIMITS } from "../../shared/connections";
import type { ConnectionApp } from "../../shared/connections";
import { cleanName } from "../people-rules";

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const TOKEN = /^[\u0021-\u007E]+$/u;

// A credential as typed: one line of printable text. Undefined: not one.
export function credential(
  v: unknown,
  max: number = CONNECTION_LIMITS.secret
): string | undefined {
  const text = typeof v === "string" ? v.trim() : "";
  return TOKEN.test(text) && text.length <= max ? text : undefined;
}

// Null: no app was given. Undefined: what was given is not one.
export function connectionApp(v: unknown): ConnectionApp | null | undefined {
  if (v === undefined || v === null) {
    return null;
  }
  if (!isRecord(v)) {
    return undefined;
  }
  const clientId = credential(v.clientId, CONNECTION_LIMITS.appId);
  const given = v.clientSecret !== undefined && v.clientSecret !== "";
  const clientSecret = given ? credential(v.clientSecret) : undefined;
  if (clientId === undefined || (given && clientSecret === undefined)) {
    return undefined;
  }
  return { clientId, ...(clientSecret === undefined ? {} : { clientSecret }) };
}

export function connectionName(v: unknown): string | undefined {
  const name = typeof v === "string" ? cleanName(v) : "";
  return name !== "" && name.length <= CONNECTION_LIMITS.name
    ? name
    : undefined;
}

// The answers to a catalog entry's questions, as text and nothing else.
export function catalogValues(v: unknown): Record<string, string> {
  if (!isRecord(v)) {
    return {};
  }
  return Object.fromEntries(
    Object.entries(v).flatMap(([key, value]) =>
      typeof value === "string" &&
      value.length <= CONNECTION_LIMITS.secret &&
      /^[a-z]{1,40}$/u.test(key)
        ? [[key, value] as const]
        : []
    )
  );
}
