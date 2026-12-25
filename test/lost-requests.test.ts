// What a failed browser test of the PostgreSQL proof prints about the requests
// its pages lost (test/helpers/lost-requests.ts). CI's log is public.
import { describe, expect, it } from "vitest";

import { lostRequest } from "./helpers/lost-requests";

const line = (url: string, errorText?: string): string =>
  lostRequest({
    failure: () => (errorText === undefined ? null : { errorText }),
    method: () => "GET",
    url: () => url,
  });

describe("a request a page lost", () => {
  it("says the method, the path and why", () => {
    expect(
      line("http://127.0.0.1:4000/assets/a.css", "net::ERR_NETWORK_CHANGED")
    ).toBe("GET /assets/a.css: net::ERR_NETWORK_CHANGED");
    expect(line("http://127.0.0.1:4000/")).toBe("GET /: no reason given");
  });

  it("leaves out what could let someone in", () => {
    const secret = "fixture-secret-0123456789abcdef";
    for (const url of [
      `http://127.0.0.1:4000/?code=${secret}`,
      `http://127.0.0.1:4000/?invite=${secret}#${secret}`,
      `http://ana:${secret}@127.0.0.1:4000/#/c/${secret}`,
      `http://127.0.0.1:4000/gatilho/${secret}`,
      `data:text/plain,${secret}`,
      `blob:http://127.0.0.1:4000/${secret}`,
    ]) {
      expect(line(url, "net::ERR_FAILED")).not.toContain(secret);
    }
  });

  it("tells another site's from ours", () => {
    expect(line("https://example.com/a?b=c", "net::ERR_FAILED")).toBe(
      "GET /a (another site): net::ERR_FAILED"
    );
  });
});
