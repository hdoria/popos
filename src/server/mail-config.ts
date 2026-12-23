// The SMTP server that sends the sign-in codes, from the operator's settings
// (docs/server.md). Nothing here sends anything or needs a package, so the
// client installer (ops/new-client.ts) checks the same settings before a server
// reads them. A problem names the setting and never repeats what it says.
import { readFileSync, statSync } from "node:fs";
import path from "node:path";

import { signInEmail } from "../shared/sign-in-email";

export interface MailConfig {
  from: string;
  host: string;
  password?: string;
  port: number;
  // `tls` from the first byte, `starttls` before anything is said, or `none`,
  // which only this machine's own address may have.
  security: "none" | "starttls" | "tls";
  user?: string;
}

const NAMES = [
  "HOST",
  "PORT",
  "SECURITY",
  "USER",
  "PASSWORD",
  "PASSWORD_FILE",
  "FROM",
] as const;
type Name = (typeof NAMES)[number];

const HOST = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/iu;
const IPV6 = /^[0-9a-f:.]{2,45}$/iu;
const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|::1)$/iu;
const LONGEST_SECRET = 1024;
const PORTS = { none: 25, starttls: 587, tls: 465 } as const;

const wrong = (name: Name, why: string): never => {
  throw new Error(`TUCANO_SMTP_${name} ${why}`);
};

function secretFile(file: string): string {
  if (!path.isAbsolute(file)) {
    wrong("PASSWORD_FILE", "must be an absolute path");
  }
  try {
    if (statSync(file).size <= LONGEST_SECRET) {
      return readFileSync(file, "utf-8").replace(/\r?\n$/u, "");
    }
  } catch {
    return wrong("PASSWORD_FILE", "names a file this server can't read");
  }
  return wrong(
    "PASSWORD_FILE",
    "names a file that is too large for a password"
  );
}

function securityOf(asked: string | undefined, port: string | undefined) {
  if (asked === undefined) {
    return port === "465" ? "tls" : "starttls";
  }
  return asked === "tls" || asked === "starttls" || asked === "none"
    ? asked
    : wrong("SECURITY", "must be tls, starttls or none");
}

function portOf(asked: string | undefined, security: MailConfig["security"]) {
  const port = asked === undefined ? PORTS[security] : Number(asked);
  return Number.isInteger(port) && port >= 1 && port <= 65_535
    ? port
    : wrong("PORT", "must be a port number from 1 to 65535");
}

function credentials(
  set: Partial<Record<Name, string>>
): Pick<MailConfig, "password" | "user"> {
  if (set.PASSWORD !== undefined && set.PASSWORD_FILE !== undefined) {
    wrong("PASSWORD_FILE", "and TUCANO_SMTP_PASSWORD can't both be set");
  }
  const password =
    set.PASSWORD_FILE === undefined
      ? set.PASSWORD
      : secretFile(set.PASSWORD_FILE);
  if (set.USER === undefined && password === undefined) {
    return {};
  }
  if (set.USER === undefined) {
    return wrong("USER", "is missing: there is a password for it");
  }
  if (password === undefined || password === "") {
    return wrong("PASSWORD", "is missing: there is a user for it");
  }
  return { password, user: set.USER };
}

// Undefined when no SMTP setting has a value: this server sends no email.
export function mailConfig(
  env: Readonly<Record<string, string | undefined>>
): MailConfig | undefined {
  const set: Partial<Record<Name, string>> = Object.fromEntries(
    NAMES.flatMap((name) => {
      const value = env[`TUCANO_SMTP_${name}`]?.trim();
      return value === undefined || value === "" ? [] : [[name, value]];
    })
  );
  if (Object.keys(set).length === 0) {
    return undefined;
  }
  const host =
    set.HOST ??
    wrong("HOST", "is missing: other TUCANO_SMTP_ settings are set");
  if (!HOST.test(host) && !(host.includes(":") && IPV6.test(host))) {
    wrong("HOST", "must be a server's name or address, without a port");
  }
  const security = securityOf(set.SECURITY, set.PORT);
  if (security === "none" && !LOOPBACK.test(host)) {
    wrong("SECURITY", "can be none only for a server on this same machine");
  }
  const from =
    signInEmail(set.FROM) ??
    wrong(
      "FROM",
      "must be the address messages come from, like popos@example.com"
    );
  return {
    from,
    host,
    port: portOf(set.PORT, security),
    security,
    ...credentials(set),
  };
}
