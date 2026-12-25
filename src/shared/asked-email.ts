// The address someone asked to sign in with and has not confirmed, which the web
// page keeps in the browser (`localStorage`), for every tab of it, in one key for
// each person. The app takes everyone's out when it hears that the device was
// signed out (src/renderer/src/signed-out.ts), and other people's when it opens
// for someone (src/renderer/src/App.tsx). So do the page to sign in and the one of
// who was removed, which know no person and go by how the name starts and ends
// (src/server/forget-texts.ts).
export const ASKED_EMAIL = { end: ".asked", start: "popos.myEmail." } as const;
