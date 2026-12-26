// The pages a service's sign-in ends on (src/server/postgres-connectors.ts):
// what comes from the service is text there, and only a plain no ends one.
import type { ServerResponse } from "node:http";

import { describe, expect, it, vi } from "vitest";

import type { PostgresConnectors } from "../src/core/postgres/connectors";
import { SaidRefusal } from "../src/core/postgres/said-refusal";
import { DEFAULT_PAGE_BRAND } from "../src/server/brand";
import {
  nobodyHere,
  signedInAtService,
} from "../src/server/postgres-connectors";

const answer = () => {
  const end = vi.fn<(body: string) => void>();
  const res = { end, writeHead: () => res };
  return {
    html: () => String(end.mock.calls[0]?.[0]),
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- all they use of the answer
    res: res as unknown as ServerResponse,
  };
};

const MARKUP = "<img src=x onerror=alert(1)>";
const back = (query: string) => {
  const turnedDown = vi.fn<(state: string) => void>();
  const { html, res } = answer();
  nobodyHere(res, {
    back: new URLSearchParams(query),
    brand: DEFAULT_PAGE_BRAND,
    connectors: { turnedDown },
    lang: "en",
  });
  return { html: html(), turnedDown };
};

describe("the page a service's sign-in comes back to", () => {
  it("ends a sign-in only when the service said no and gave no code", () => {
    expect(
      back("error=access_denied&state=s").turnedDown
    ).toHaveBeenCalledExactlyOnceWith("s");
    for (const query of [
      "error=access_denied&code=c&state=s",
      "code=c&state=s",
      "state=s",
    ]) {
      expect(back(query).turnedDown).not.toHaveBeenCalled();
    }
  });

  it("says nothing of what the service wrote in the address", () => {
    const wrote = new URLSearchParams({
      error: MARKUP,
      error_description: MARKUP,
      state: MARKUP,
    });
    expect(back(String(wrote)).html).toBe(
      back("error=access_denied&state=s").html
    );
  });

  it.each(["name", "refusal"])("shows a service's %s as text", async (from) => {
    const finish = vi.fn<PostgresConnectors["finish"]>();
    if (from === "name") {
      finish.mockResolvedValue({ name: MARKUP });
    } else {
      finish.mockRejectedValue(new SaidRefusal(() => MARKUP));
    }
    const { html, res } = answer();
    await signedInAtService(
      {
        brand: DEFAULT_PAGE_BRAND,
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- all it uses of the class
        connectors: { finish } as unknown as PostgresConnectors,
        inApp: false,
        lang: "en",
        pages: {
          connectionsChanged: vi.fn<() => void>(),
          register: vi.fn<() => void>(),
        },
      },
      res,
      new URL("https://popos.example.com/connectors/callback?state=s&code=c"),
      "ana"
    );
    expect(html()).toContain("&lt;img src=x");
    expect(html()).not.toContain("<img src=x");
  });
});
