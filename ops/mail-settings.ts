// The email settings the operator wrote in an installation's server.env, checked
// before its server reads them (docs/new-client.md, "Email"). Only those lines
// are read: the rest of the file is the server's.
import { existsSync, readFileSync } from "node:fs";

import { mailConfig } from "../src/server/mail-config";
import { parseEnv } from "./installation";

const OURS = /^\s*(?:export\s+)?TUCANO_SMTP_/u;

// What new-client says of them, without the user or the password.
export function mailSaid(file: string): string {
  const lines = existsSync(file)
    ? readFileSync(file, "utf-8").split(/\r?\n/u)
    : [];
  // The others are left blank, so a problem names the line it is on.
  const text = lines.map((line) => (OURS.test(line) ? line : "")).join("\n");
  const env = parseEnv(text, file);
  if ((env.TUCANO_SMTP_PASSWORD_FILE ?? "") !== "") {
    throw new Error(
      `${file}: the server runs in a container and can't read a file of this host. Use TUCANO_SMTP_PASSWORD in place of TUCANO_SMTP_PASSWORD_FILE`
    );
  }
  try {
    const mail = mailConfig(env);
    return mail
      ? `codes from ${mail.from}, through ${mail.host}:${mail.port} (${mail.security === "none" ? "no TLS" : mail.security})`
      : "none, so people sign in with links only";
  } catch (error) {
    const why = error instanceof Error ? error.message : "it can't be read";
    throw new Error(`${file}: ${why}`, { cause: error });
  }
}
