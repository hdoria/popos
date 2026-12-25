// The address asked for in this browser, and until when a code typed here for it
// may have counted: 0 while none was. The network can lose the answer to one
// that did, and then only this tells the change was made here
// (components/MyEmail.tsx). Every tab of this browser reads it, until this device
// is signed out.
import { ASKED_EMAIL } from "../../shared/asked-email";
import { getState } from "./store";

const askedKey = (personId: string): string =>
  `${ASKED_EMAIL.start}${personId}${ASKED_EMAIL.end}`;
// Until this page goes, which is a moment after it hears that this device was
// signed out. Signing in again opens another page, which starts without this.
let signedOut = false;

export const askedHere = (
  personId: string
): { email: string | undefined; until: number } => {
  const kept = localStorage.getItem(askedKey(personId)) ?? "";
  const [until, email] = kept.split(" ");
  return { email, until: Number(until) };
};

// The only way in, so an answer that comes after the device was signed out
// leaves none.
export const keepAsked = (
  personId: string,
  email: string,
  until: number
): void => {
  if (signedOut) {
    return;
  }
  try {
    localStorage.setItem(askedKey(personId), `${until} ${email}`);
  } catch {
    // A full storage only costs a notice too many.
  }
};

export const dropAsked = (personId: string): void => {
  localStorage.removeItem(askedKey(personId));
};

const dropAllBut = (kept?: string): void => {
  try {
    for (const key of Object.keys(localStorage)) {
      if (
        key.startsWith(ASKED_EMAIL.start) &&
        key.endsWith(ASKED_EMAIL.end) &&
        key !== kept
      ) {
        localStorage.removeItem(key);
      }
    }
  } catch {
    // Storage is off: nothing was kept.
  }
};

// This device was signed out: no address stays in it, whoever asked for it.
export const forgetAskedEmails = (): void => {
  signedOut = true;
  dropAllBut();
};

// As soon as the page knows who it is (App.tsx): with a link, someone may sign in
// after another person without the page to sign in between them.
export const dropOthersAsked = (): void => {
  const { you } = getState();
  if (you !== "") {
    dropAllBut(askedKey(you));
  }
};
