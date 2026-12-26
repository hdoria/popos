// The key agents search the web with, as a signed-in page asks for it (docs/adr/0018-paginas-da-web.md). Each call goes
// to PostgresWebSearch with the id the sign-in found, which decides who may do what. No answer, event, refusal or log
// line here carries the key.
import { Refusal } from "../core/postgres/refusal";
import type { PostgresWebSearch } from "../core/postgres/web-search";
import { AdministrationRefusal } from "../shared/administration";
import type { Method, Params, Result } from "../shared/rpc";
import { limitError, paramsError } from "../shared/rpc-shapes";
import type { PostgresChatPages } from "./postgres-chat";
import { REFUSED } from "./postgres-people";

type Pages = Pick<PostgresChatPages, "connectionsChanged" | "register">;

export function serveWebSearch(pages: Pages, search: PostgresWebSearch): void {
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
        throw error instanceof AdministrationRefusal
          ? new Refusal(REFUSED[error.code](), error.code)
          : error;
      }
    });
  };

  on("webSearch", async (actorId) => await search.settings(actorId));
  on("setWebSearchKey", async (actorId, p) => {
    await search.connect(actorId, p.key);
    pages.connectionsChanged();
  });
  on("checkWebSearchKey", async (actorId) => {
    await search.check(actorId);
    pages.connectionsChanged();
  });
  on("removeWebSearchKey", async (actorId) => {
    await search.remove(actorId);
    pages.connectionsChanged();
  });
}
