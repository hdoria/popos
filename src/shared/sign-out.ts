// What the server (src/server/sign-out.ts) and the desktop app
// (src/main/sign-out.ts) agree on about signing a device out.
export const SIGN_OUT = "/sign-out";

// On every answer that means the key opens nothing any more. Whatever stands
// in front of the server, such as a network's own sign-in page, can answer any
// address with any status, but not with this.
export const KEY_ENDED = "x-key-ended";
