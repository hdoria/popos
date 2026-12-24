// What new-client says of the email settings in an installation's server.env,
// and what it refuses before any server reads them (ops/mail-settings.ts).
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { expect, test } from "vitest";

import { mailSaid } from "../ops/mail-settings";

const folder = mkdtempSync(path.join(tmpdir(), "mail-settings-"));
const file = path.join(folder, "server.env");

// The first line is the server's: one this command can't read stops nothing.
const write = (...lines: string[]): void => {
  writeFileSync(
    file,
    [
      "export TUCANO_OPENAI_API_KEY=x",
      "TUCANO_SMTP_HOST=smtp.example.com",
      "TUCANO_SMTP_FROM=popos@example.com",
      ...lines,
    ].join("\n")
  );
};

test("says who sends the codes, and never the user or the password", () => {
  expect(mailSaid(path.join(folder, "none.env"))).toMatch(/^none/u);
  write("TUCANO_SMTP_USER=someone", "TUCANO_SMTP_PASSWORD='not a real one'");
  expect(mailSaid(file)).toBe(
    "codes from popos@example.com, through smtp.example.com:587 (starttls)"
  );
});

test.each([
  ["TUCANO_SMTP_SECURITY=none", /server\.env: TUCANO_SMTP_SECURITY/u],
  ["export TUCANO_SMTP_USER=someone", /server\.env: line 4/u],
  ["TUCANO_SMTP_PASSWORD=$HOME", /server\.env: line 4/u],
  ["TUCANO_SMTP_PASSWORD_FILE=/state/word", /Use TUCANO_SMTP_PASSWORD /u],
])("refuses %s, which its server would not take", (line, why) => {
  write(line);
  expect(() => mailSaid(file)).toThrow(why);
  expect(() => mailSaid(file)).not.toThrow("someone");
});
