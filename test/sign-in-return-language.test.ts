// A service's sign-in refused on the way back (src/server/postgres-connectors.ts):
// said in the language of whoever asked, not the server's, on the page and to
// the desktop app.
import type { ServerResponse } from "node:http";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { PostgresConnectors } from "../src/core/postgres/connectors";
import { DEFAULT_PAGE_BRAND } from "../src/server/brand";
import { signedInAtService } from "../src/server/postgres-connectors";
import { AdministrationRefusal } from "../src/shared/administration";
import { inLang, L, lang, setLang } from "../src/shared/lang";

const was = lang();

const answered = async (inApp: boolean): Promise<string> => {
  const end = vi.fn<(body: string) => void>();
  const finish = vi
    .fn<PostgresConnectors["finish"]>()
    .mockRejectedValue(new AdministrationRefusal("not-allowed", "refused"));
  const res = { end, writeHead: () => res };
  await signedInAtService(
    {
      brand: DEFAULT_PAGE_BRAND,
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- all it uses of the class
      connectors: { finish } as unknown as PostgresConnectors,
      inApp,
      lang: "en",
      pages: {
        connectionsChanged: vi.fn<() => void>(),
        register: vi.fn<() => void>(),
      },
    },
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- all it uses of the answer
    res as unknown as ServerResponse,
    new URL("https://popos.example.com/connectors/callback?state=s&code=c"),
    "ana"
  );
  return String(end.mock.calls[0]?.[0]);
};

describe("a sign-in refused on the way back", () => {
  beforeAll(() => {
    setLang("pt");
  });

  afterAll(() => {
    setLang(was);
  });

  it.each([true, false])(
    "speaks the asker's language (app: %s)",
    async (inApp) => {
      const why = inLang("en", () =>
        L("server.postgresPeople.youDontHavePermission")
      );
      const said = await answered(inApp);
      // The page escapes an apostrophe.
      expect(said.replaceAll("&#39;", "'")).toContain(why);
    }
  );
});
