// Which refusals a browser test of the PostgreSQL proof takes from its pages
// while it restarts the server (test/helpers/restart-refusals.ts).
import { describe, expect, it } from "vitest";

import { watchRefusals } from "./helpers/restart-refusals";
import type { Answer, PageRefusals } from "./helpers/restart-refusals";

interface OpenPage extends PageRefusals {
  answered: (status: number, path?: string) => void;
  loads: () => void;
}

const openPage = (): OpenPage => {
  const listeners = new Map<string, (answer: Answer) => void>();
  const refusals = watchRefusals({
    on: (event: string, listener: (answer: Answer) => void) =>
      listeners.set(event, listener),
  });
  const hears = (event: string, status: number, path: string): void => {
    listeners.get(event)?.({
      status: () => status,
      url: () => `http://127.0.0.1:4000${path}`,
    });
  };
  return {
    ...refusals,
    answered: (status: number, path = "/rpc?c=line") => {
      hears("response", status, path);
    },
    loads: () => {
      hears("load", 200, "/");
    },
  };
};

describe("what a page is refused around a restart of the server", () => {
  it("takes the 410 of the old line until the page loads again", () => {
    const page = openPage();
    page.serverStops();
    page.answered(410);
    page.serverAnswers();
    page.answered(410);
    expect(page.failed).toStrictEqual([]);
  });

  it("refuses the same 410 before the server stops and after the page loads", () => {
    const page = openPage();
    page.answered(410);
    expect(page.failed).toStrictEqual(["410 /rpc"]);
    page.serverStops();
    page.serverAnswers();
    page.loads();
    page.answered(410);
    expect(page.failed).toStrictEqual(["410 /rpc", "410 /rpc"]);
  });

  it("ends the 410 with the page and the 503 with the server, whichever is first", () => {
    const page = openPage();
    page.serverStops();
    page.loads();
    page.answered(503);
    expect(page.failed).toStrictEqual([]);
    page.answered(410);
    expect(page.failed).toStrictEqual(["410 /rpc"]);
  });

  it("gives a page that is back nothing for one that isn't", () => {
    const back = openPage();
    const away = openPage();
    for (const page of [back, away]) {
      page.serverStops();
      page.serverAnswers();
    }
    back.loads();
    back.answered(410);
    away.answered(410);
    expect(back.failed).toStrictEqual(["410 /rpc"]);
    expect(away.failed).toStrictEqual([]);
  });

  it("takes the 503 only until the next server answers", () => {
    const page = openPage();
    page.answered(503);
    page.serverStops();
    page.answered(503);
    expect(page.failed).toStrictEqual(["503 /rpc"]);
    page.serverAnswers();
    page.answered(503);
    expect(page.failed).toStrictEqual(["503 /rpc", "503 /rpc"]);
  });

  it("refuses any other code, and these on any other path, during the restart too", () => {
    const page = openPage();
    page.serverStops();
    for (const status of [400, 401, 403, 404, 413, 500, 502]) {
      page.answered(status);
    }
    page.answered(410, "/viewing?c=line");
    page.answered(503, "/viewing?c=line");
    page.answered(410, "/artifact/1/quadro.png");
    expect(page.failed).toStrictEqual([
      "400 /rpc",
      "401 /rpc",
      "403 /rpc",
      "404 /rpc",
      "413 /rpc",
      "500 /rpc",
      "502 /rpc",
      "410 /viewing",
      "503 /viewing",
      "410 /artifact/1/quadro.png",
    ]);
  });

  it("starts again with each restart", () => {
    const page = openPage();
    for (let restarts = 0; restarts < 2; restarts += 1) {
      page.serverStops();
      page.answered(503);
      page.serverAnswers();
      page.answered(410);
      page.loads();
    }
    expect(page.failed).toStrictEqual([]);
  });

  it("leaves alone what went well, and the icon a browser asks for by itself", () => {
    const page = openPage();
    page.answered(204);
    page.answered(304, "/assets/a.js");
    page.answered(404, "/favicon.ico");
    expect(page.failed).toStrictEqual([]);
  });
});
