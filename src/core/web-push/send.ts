// One message handed to the push service of a browser. The address comes from
// a page, so it is only used when it is one of the services browsers have.
import { encrypted } from "./encrypt";
import type { PushKeys } from "./encrypt";
import type { PushIdentity } from "./vapid";

const DAY_S = 24 * 60 * 60;
const WAIT_MS = 10_000;
const MOST_LATER_MS = 5 * 60_000;

// Chrome, Edge on Android, Brave, Opera and Samsung; Firefox; Edge on Windows;
// Safari.
const SERVICES: [string, RegExp][] = [
  ["google", /^fcm\.googleapis\.com$/u],
  ["mozilla", /^[a-z0-9-]+\.push\.services\.mozilla\.com$/u],
  ["microsoft", /^[a-z0-9-]+\.notify\.windows\.com$/u],
  ["apple", /^[a-z0-9-]+\.push\.apple\.com$/u],
];

export interface PushAddress extends PushKeys {
  endpoint: string;
}

export interface PushMessage {
  // Takes the place of one with the same tag still waiting for the device.
  tag: string;
  text: string;
  urgent: boolean;
}

export type Sent =
  // The device's address is no longer one: nothing goes there again.
  | { status: "gone" }
  // Nothing to gain from trying again.
  | { code: number; status: "refused" }
  | { after?: number; code?: number; status: "later" }
  | { status: "sent" };

export type PushSend = (
  to: PushAddress,
  message: PushMessage,
  signal: AbortSignal
) => Promise<Sent>;

// Which of them an address is of, whatever machine of theirs it names.
export function pushService(endpoint: string): string | undefined {
  const url = URL.parse(endpoint);
  if (
    url?.protocol !== "https:" ||
    url.port !== "" ||
    url.username !== "" ||
    url.password !== "" ||
    url.hash !== ""
  ) {
    return undefined;
  }
  const found = SERVICES.find(([, host]) => host.test(url.hostname));
  return found?.[0];
}

export const isPushService = (endpoint: string): boolean =>
  pushService(endpoint) !== undefined;

// Retry-After, in seconds or as a date. A date is by the clock of the service,
// which the answer's own Date tells: this server's may be wrong, and only
// counts when that one is missing or can't be read.
function waitAsked(headers: Headers, now: number): number | undefined {
  const asked = headers.get("retry-after");
  if (asked === null) {
    return undefined;
  }
  const answered = Date.parse(headers.get("date") ?? "");
  const ms = /^\d+$/u.test(asked)
    ? Number(asked) * 1000
    : Date.parse(asked) - (Number.isNaN(answered) ? now : answered);
  return Number.isNaN(ms)
    ? undefined
    : Math.min(Math.max(ms, 0), MOST_LATER_MS);
}

function outcome(answer: Response, now: number): Sent {
  const { headers, ok, status: code } = answer;
  if (ok) {
    return { status: "sent" };
  }
  if (code === 404 || code === 410) {
    return { status: "gone" };
  }
  if (code === 429 || code >= 500) {
    const after = waitAsked(headers, now);
    return {
      code,
      status: "later",
      ...(after === undefined ? {} : { after }),
    };
  }
  return { code, status: "refused" };
}

export function pushSender(
  identity: PushIdentity,
  request: typeof fetch = fetch
): PushSend {
  return async (to, message, signal) => {
    const now = Date.now();
    if (!isPushService(to.endpoint)) {
      return { status: "gone" };
    }
    const body = encrypted(message.text, to);
    try {
      const answer = await request(to.endpoint, {
        body: new Uint8Array(body),
        headers: {
          authorization: identity.authorization(to.endpoint, now),
          "content-encoding": "aes128gcm",
          "content-type": "application/octet-stream",
          topic: identity.topic(to.endpoint, message.tag),
          ttl: String(DAY_S),
          urgency: message.urgent ? "high" : "normal",
        },
        method: "POST",
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(WAIT_MS)]),
      });
      await answer.body?.cancel();
      return outcome(answer, now);
    } catch {
      // No answer, a redirect or a service too slow. What it said, or where
      // it is, is never told.
      return { status: "later" };
    }
  };
}
