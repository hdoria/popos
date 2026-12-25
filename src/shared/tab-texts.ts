// What someone typed and has not sent or saved, which the web page keeps in its
// tab (`sessionStorage`) through a reload. A new one goes on this list: the
// pages of a browser nobody is signed in on remove every one of them
// (src/server/forget-texts.ts), as the app does when it hears that the device
// was signed out (src/renderer/src/signed-out.ts).
export const TAB_TEXTS = {
  agentEdits: "tucano-agent-edits",
  drafts: "tucano-drafts",
  proposalDrafts: "tucano-proposal-drafts",
} as const;
