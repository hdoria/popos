// The outside services agents may use, as a signed-in page asks for them
// (docs/postgres-connectors.md). Each call goes to PostgresConnectors with the
// id the sign-in found, which decides who may do what. No answer, event,
// refusal or log line here carries a secret, a code or a state.
import type { ServerResponse } from "node:http";

import type { PostgresConnectors } from "../core/postgres/connectors";
import { Refusal } from "../core/postgres/refusal";
import { SaidRefusal } from "../core/postgres/said-refusal";
import { AdministrationRefusal } from "../shared/administration";
import { inLang, L } from "../shared/lang";
import type { Lang } from "../shared/lang";
import type { Method, Params, Result } from "../shared/rpc";
import { limitError, paramsError } from "../shared/rpc-shapes";
import type { PageBrand } from "./brand";
import { BASE_HEADERS } from "./guard";
import { htmlPage, shell } from "./pair-http";
import { esc } from "./people";
import type { PostgresChatPages } from "./postgres-chat";
import { REFUSED } from "./postgres-people";

type Pages = Pick<PostgresChatPages, "connectionsChanged" | "register">;

const inWords = (error: unknown): unknown =>
  error instanceof AdministrationRefusal
    ? new Refusal(REFUSED[error.code](), error.code)
    : error;

export function serveConnectors(
  pages: Pages,
  connectors: PostgresConnectors
): void {
  const on = <M extends Method>(
    method: M,
    answer: (actorId: string, params: Params<M>) => Promise<Result<M>>
  ): void => {
    pages.register(method, async ({ params, person }) => {
      const wrong = paramsError(method, params) ?? limitError(method, params);
      if (wrong !== undefined) {
        throw new Refusal(wrong);
      }
      try {
        return await answer(person.id, params ?? {});
      } catch (error) {
        throw inWords(error);
      }
    });
  };

  on("connections", async (actorId) => await connectors.list(actorId));
  on(
    "connectionTools",
    async (actorId, p) => await connectors.tools(actorId, p.id)
  );
  on("connectService", async (actorId, p) => {
    const outcome = await connectors.connect(actorId, { ...p });
    if ("id" in outcome) {
      pages.connectionsChanged();
    }
    return outcome;
  });
  on("reconnectService", async (actorId, p) => {
    const outcome = await connectors.reconnect(actorId, p);
    if ("id" in outcome) {
      pages.connectionsChanged();
    }
    return outcome;
  });
  on("checkConnection", async (actorId, p) => {
    await connectors.check(actorId, p.id);
    pages.connectionsChanged();
  });
  on("renameConnection", async (actorId, p) => {
    await connectors.rename(actorId, p.id, p.name);
    pages.connectionsChanged();
  });
  on("removeConnection", async (actorId, p) => {
    await connectors.remove(actorId, p.id);
    pages.connectionsChanged();
  });
  on("setConnectionAccess", async (actorId, p) => {
    await connectors.setAccess(actorId, p);
    pages.connectionsChanged();
  });
  on("setDestinations", async (actorId, p) => {
    const saved = await connectors.setDestinations(actorId, p);
    pages.connectionsChanged();
    return saved;
  });
}

const page = (
  title: string,
  text: string,
  brand: PageBrand,
  to = "../",
  go = L("server.connectors.back", { app: brand.name })
): string =>
  shell(
    `<h2>${esc(title)}</h2><p>${esc(text)}</p><a class="go" href="${esc(to)}">${esc(go)}</a>`,
    brand
  );

const json = (res: ServerResponse, status: number, value: unknown): void => {
  res
    .writeHead(status, {
      ...BASE_HEADERS,
      "cache-control": "no-store",
      "content-type": "application/json; charset=utf-8",
    })
    .end(JSON.stringify(value));
};

// The way back from a service's sign-in, for whoever is signed in here. Another
// site sends them, so the state alone says it is a sign-in this person started.
// The page speaks the browser's language: the app around it is in another tab.
// `inApp`: an app finishes it (src/main/finish-sign-in.ts, and the phones' own
// Link) and shows no page.
export async function signedInAtService(
  o: {
    brand: PageBrand;
    connectors: PostgresConnectors;
    inApp: boolean;
    lang: Lang;
    pages: Pages;
  },
  res: ServerResponse,
  url: URL,
  personId: string
): Promise<void> {
  try {
    const { name } = await o.connectors.finish(personId, {
      code: url.searchParams.get("code"),
      iss: url.searchParams.get("iss"),
      state: url.searchParams.get("state") ?? "",
    });
    o.pages.connectionsChanged();
    if (o.inApp) {
      json(res, 200, { name });
      return;
    }
    htmlPage(
      res,
      inLang(o.lang, () =>
        page(
          L("server.connectors.done", { name }),
          L("server.connectors.doneHint"),
          o.brand
        )
      )
    );
  } catch (error) {
    inLang(o.lang, () => {
      const said = inWords(error);
      if (!(said instanceof Refusal)) {
        throw error;
      }
      const why = said instanceof SaidRefusal ? said.say() : said.message;
      if (o.inApp) {
        json(res, 400, { error: why });
        return;
      }
      htmlPage(res, page(L("server.connectors.failed"), why, o.brand), 400);
    });
  }
}

// Back from a service in a browser no one is signed in on. Whoever started in
// an app is signed in there, and `appLink` takes the way back to it. A service
// that said no sends nothing to finish with: that sign-in ends here, and the
// page says the same whether there was one or not.
export const nobodyHere = (
  res: ServerResponse,
  o: {
    appLink?: string | undefined;
    back: URLSearchParams;
    brand: PageBrand;
    connectors?: Pick<PostgresConnectors, "turnedDown"> | undefined;
    lang: Lang;
  }
): void => {
  const { appLink, back, brand } = o;
  const refused = back.has("error") && !back.has("code");
  if (refused) {
    o.connectors?.turnedDown(back.get("state") ?? "");
  }
  htmlPage(
    res,
    inLang(o.lang, () =>
      appLink === undefined
        ? page(
            L("server.connectors.failed"),
            refused
              ? L("server.connectors.turnedDown")
              : L("server.connectors.nobodyHere"),
            brand
          )
        : page(
            L("server.connectors.oneStepLeft"),
            L("server.connectors.finishInApp", { app: brand.name }),
            brand,
            appLink,
            L("server.people.openInApp")
          )
    ),
    401
  );
};
