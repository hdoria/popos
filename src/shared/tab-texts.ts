// What someone typed and has not sent or saved, which the web page keeps in its
// tab (`sessionStorage`) through a reload. A new one goes on this list: the
// page to sign in and the one of who was removed take every one of them out
// (src/server/forget-texts.ts), as the app does when it hears that the device
// was signed out (src/renderer/src/signed-out.ts).
export const TAB_TEXTS = {
  agentEdits: "tucano-agent-edits",
  drafts: "tucano-drafts",
  proposalDrafts: "tucano-proposal-drafts",
} as const;
