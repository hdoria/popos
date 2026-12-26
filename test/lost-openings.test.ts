// Which errors of its pages a browser test lets go (test/helpers/lost-openings.ts):
// one for each opening the network lost, and nothing else.
import type { Page } from "playwright";
import { describe, expect, it } from "vitest";

import {
  hearPage,
  NO_ANSWER,
  nothingHeard,
  wentWrong,
} from "./helpers/lost-openings";

const NETWORK_CHANGED = "net::ERR_NETWORK_CHANGED";

const listened = () => {
  const hears = new Map<string, (what: unknown) => void>();
  const page: unknown = {
    on: (event: string, hear: (what: unknown) => void) => {
      hears.set(event, hear);
    },
  };
  const heard = nothingHeard();
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only the page's events are used
  hearPage(page as Page, heard);
  return {
    left: () => wentWrong(heard),
    loses: (method: string, errorText = NETWORK_CHANGED): void => {
      hears.get("requestfailed")?.({
        failure: () => ({ errorText }),
        postData: () => JSON.stringify({ id: 1, method }),
        url: () => "http://127.0.0.1:4000/rpc?c=1",
      });
    },
    throws: (message: string): void => {
      hears.get("pageerror")?.(new Error(message));
    },
  };
};

describe("the errors of a page that lost its opening", () => {
  it("lets go of one for each opening the network lost", () => {
    const page = listened();
    page.loses("snapshot");
    page.throws(NO_ANSWER);
    expect(page.left()).toStrictEqual([]);
    page.throws(NO_ANSWER);
    expect(page.left()).toStrictEqual([NO_ANSWER]);
  });

  it("keeps every other error, and those of anything else that was lost", () => {
    const page = listened();
    page.loses("snapshot");
    page.throws("undefined is not a function");
    expect(page.left()).toStrictEqual(["undefined is not a function"]);

    const other = listened();
    other.loses("openInvites");
    other.throws(NO_ANSWER);
    expect(other.left()).toStrictEqual([NO_ANSWER]);
  });

  it("keeps the error when it wasn't the network that went", () => {
    const page = listened();
    page.loses("snapshot", "net::ERR_CONNECTION_REFUSED");
    page.throws(NO_ANSWER);
    expect(page.left()).toStrictEqual([NO_ANSWER]);
  });
});
