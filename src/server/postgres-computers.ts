// Where agents run code, as a signed-in page asks for it
// (docs/agent-computers.md). Each call goes to PostgresComputers with the id
// the sign-in found, which decides who may do what. What a runner's link asks
// comes in by a door of its own (runner-door.ts).
import type { PostgresComputers } from "../core/postgres/computers";
import { Refusal } from "../core/postgres/refusal";
import { AdministrationRefusal } from "../shared/administration";
import type { Method, Params, Result } from "../shared/rpc";
import { limitError, paramsError } from "../shared/rpc-shapes";
import type { PostgresChatPages } from "./postgres-chat";
import { REFUSED } from "./postgres-people";

export function serveComputers(
  pages: Pick<PostgresChatPages, "computersChanged" | "register">,
  computers: PostgresComputers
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
        throw error instanceof AdministrationRefusal
          ? new Refusal(REFUSED[error.code](), error.code)
          : error;
      }
    });
  };

  on("agentComputers", async (actorId) => await computers.list(actorId));
  on(
    "agentsWithComputer",
    async (actorId) => await computers.usableBy(actorId)
  );
  on("addRunner", async (actorId, p) => {
    const added = await computers.add(actorId, p.name);
    pages.computersChanged();
    return added;
  });
  on("checkRunner", async (actorId, p) => {
    await computers.check(actorId, p.id);
  });
  on("removeRunner", async (actorId, p) => {
    await computers.remove(actorId, p.id);
    pages.computersChanged();
  });
  on("setComputerAccess", async (actorId, p) => {
    await computers.setAccess(actorId, p);
    pages.computersChanged();
  });
}
