// What a device may be told of while the app is closed (docs/postgres-push.md).

// Everything, only what is for its person, or nothing.
export const PUSH_LEVELS = ["all", "mine", "off"] as const;
export type PushLevel = (typeof PUSH_LEVELS)[number];

// Why a device is told, the most pressing first. All but `message` are for
// its person: something to approve, a question to answer, their name, an
// answer in a thread they follow, what someone wrote only to them.
export type PushWhy =
  | "approval"
  | "question"
  | "mention"
  | "reply"
  | "direct"
  | "message";

// What reaches the service worker of the page, and nothing else: no words, no
// name, no channel.
export interface PushNote {
  body: string;
  conversationId: string;
  // Sounds again when it takes the place of one already on screen.
  again: boolean;
  tag: string;
  threadId?: string;
  title: string;
}

// What a page hands over for its browser, once it was allowed to.
export interface PushSubscribed {
  auth: string;
  endpoint: string;
  p256dh: string;
}
