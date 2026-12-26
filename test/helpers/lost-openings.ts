// What a browser test's pages threw, but for the one error a page throws when
// the network loses the first thing it asks for: the page then starts over by
// itself (startOver in src/server/index.ts). A container that comes up beside a
// test makes Chromium drop requests.
import type { Page, Request } from "playwright";

// What a page throws when no answer came to what it asked.
export const NO_ANSWER =
  "O servidor não confirmou a operação. Confira a conversa antes de tentar de novo.";

// What Chromium says when the network went. A connection the server dropped, or
// a page that gave up waiting, reads otherwise, and is something wrong.
const NETWORK_WENT = /^net::ERR_(?:INTERNET_DISCONNECTED|NETWORK_CHANGED)$/u;

export const opens = (request: Pick<Request, "postData" | "url">): boolean =>
  new URL(request.url()).pathname === "/rpc" &&
  /"method":"snapshot"/u.test(request.postData() ?? "");

export interface Heard {
  lostOpenings: number;
  thrown: string[];
}

export const nothingHeard = (): Heard => ({ lostOpenings: 0, thrown: [] });

export const hearPage = (page: Page, heard: Heard): void => {
  page.on("requestfailed", (request) => {
    const why = request.failure()?.errorText ?? "";
    if (opens(request) && NETWORK_WENT.test(why)) {
      heard.lostOpenings += 1;
    }
  });
  page.on("pageerror", ({ message }) => {
    heard.thrown.push(message);
  });
};

// One error is allowed for each opening that was lost, and no other.
export const wentWrong = ({ lostOpenings, thrown }: Heard): string[] => [
  ...thrown.filter((message) => message !== NO_ANSWER),
  ...thrown.filter((message) => message === NO_ANSWER).slice(lostOpenings),
];
