// The AI providers, as a signed-in page asks for them (docs/postgres-agents.md).
// Each call goes to PostgresAiConnections with the id the sign-in found, which
// decides who may do what. No answer, event or refusal carries a key.
import type { PostgresAiConnections } from "../core/postgres/ai-connections";
import { Refusal } from "../core/postgres/refusal";
import { AdministrationRefusal } from "../shared/administration";
import type { Method, Params, Result } from "../shared/rpc";
import { limitError, paramsError } from "../shared/rpc-shapes";
import type { PostgresChatPages } from "./postgres-chat";
import { REFUSED } from "./postgres-people";

type Pages = Pick<PostgresChatPages, "aiChanged" | "register">;

export function serveAi(pages: Pages, ai: PostgresAiConnections): void {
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
        if (error instanceof AdministrationRefusal) {
          throw new Refusal(REFUSED[error.code](), error.code);
        }
        throw error;
      }
    });
  };

  on("aiSettings", async (actorId) => await ai.settings(actorId));
  on("aiOptions", async (actorId) => await ai.options(actorId));
  on("connectAiProvider", async (actorId, p) => {
    await ai.connect(actorId, p);
    pages.aiChanged();
  });
  on("checkAiProvider", async (actorId, p) => {
    await ai.check(actorId, p.provider);
    pages.aiChanged();
  });
  on("removeAiProvider", async (actorId, p) => {
    await ai.remove(actorId, p.provider);
    pages.aiChanged();
  });
  on("setAiDefault", async (actorId, p) => {
    await ai.setDefault(actorId, p.choice);
    pages.aiChanged();
  });
}
