// The one way an address is written wherever people sign in with it: compared,
// stored and limited in this form. Letters outside ASCII are refused before
// lowering the case, since some of them lower to an ASCII letter (the Kelvin
// sign to `k`) and would turn one mailbox into another's.
const LOCAL = String.raw`[a-z0-9!#$%&'*+/=?^_\x60{|}~-]+`;
const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const ADDRESS = new RegExp(
  String.raw`^${LOCAL}(?:\.${LOCAL})*@(?:${LABEL}\.)+${LABEL}$`,
  "u"
);
const ASCII = /^[!-~]{3,254}$/u;
const LONGEST_LOCAL = 64;

export function signInEmail(value: unknown): string | undefined {
  const typed = typeof value === "string" ? value.trim() : "";
  if (!ASCII.test(typed)) {
    return undefined;
  }
  const email = typed.toLowerCase();
  return ADDRESS.test(email) && email.indexOf("@") <= LONGEST_LOCAL
    ? email
    : undefined;
}

export const CODE_DIGITS = 6;

// A code as people type or paste it, "123 456" too.
export function typedCode(value: unknown): string | undefined {
  const code = typeof value === "string" ? value.replaceAll(/[\s-]/gu, "") : "";
  return /^\d{6}$/u.test(code) ? code : undefined;
}

// What a person's own settings say of the address they sign in with.
export interface MyEmail {
  confirmedAt?: number;
  email?: string;
  // Waiting for the code sent to it, asked for on this device. `unsent`: the
  // last try to send it failed, or its answer was lost and it may have gone.
  // Only this person's own settings say so.
  pending?: PendingEmail & { unsent: boolean };
  // Since when this device is signed in.
  signedInAt?: number;
}

// The answer to a code typed in one's own settings. `taken`: another person has
// the address, said only to someone who reads its mail.
export type ConfirmedEmail =
  | { confirmedAt: number; email: string; status: "done" }
  | { left: number; status: "wrong" }
  | { status: "gone" | "taken" };

export interface PendingEmail {
  email: string;
  expiresAt: number;
  resendAt: number;
}
