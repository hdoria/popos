// What an open page may be refused while a browser test of the PostgreSQL proof
// restarts its server (src/server/postgres-chat.ts). Both are about /rpc, each
// for its own time. Any other refusal, or one of these at another moment, is a
// failure of the page. Only the icon a browser asks for by itself never counts.

export interface Answer {
  status: () => number;
  url: () => string;
}

// What is heard of a page: Playwright's own, or a stand-in.
interface Heard {
  on: {
    (event: "load", listener: () => void): unknown;
    (event: "response", listener: (answer: Answer) => void): unknown;
  };
}

export interface PageRefusals {
  // The ones that weren't expected, such as "410 /rpc".
  failed: string[];
  serverAnswers: () => void;
  serverStops: () => void;
}

export const watchRefusals = (page: Heard): PageRefusals => {
  const failed: string[] = [];
  // 503: a server that is stopping refuses what its pages still ask, and they
  // ask again of the next one.
  let stopping = false;
  // 410: the next server doesn't know the line this page had, and the page
  // starts over. The server is back before the page is, so this lasts until the
  // page has loaded again, whatever the others did.
  let lineLost = false;
  page.on("load", () => {
    lineLost = false;
  });
  page.on("response", (answer) => {
    const status = answer.status();
    const { pathname } = new URL(answer.url());
    const expected =
      pathname === "/rpc" &&
      ((status === 503 && stopping) || (status === 410 && lineLost));
    if (status >= 400 && pathname !== "/favicon.ico" && !expected) {
      failed.push(`${String(status)} ${pathname}`);
    }
  });
  return {
    failed,
    serverAnswers: () => {
      stopping = false;
    },
    serverStops: () => {
      stopping = true;
      lineLost = true;
    },
  };
};
