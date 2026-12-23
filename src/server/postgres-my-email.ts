// The address a signed-in person comes in with (docs/adr/0013): myEmail,
// askMyEmail and confirmMyEmail, for the person the sign-in found and nobody
// else. Registered only on a server that sends email, so the app offers it only
// there.
import type { PostgresMyEmail } from "../core/postgres/my-email";
import { Refusal } from "../core/postgres/refusal";
import { AdministrationRefusal } from "../shared/administration";
import { lang } from "../shared/lang";
import type { Method, Params, Result } from "../shared/rpc";
import { limitError, paramsError } from "../shared/rpc-shapes";
import type { PostgresChatPages } from "./postgres-chat";
import { REFUSED } from "./postgres-people";

type MyMethod = "askMyEmail" | "confirmMyEmail" | "myEmail";
type Pages = Pick<PostgresChatPages, "register" | "tell">;

export function serveMyEmail(
  pages: Pages,
  mine: PostgresMyEmail,
  product: string
): void {
  const on = <M extends MyMethod & Method>(
    method: M,
    answer: (
      me: { device: string; personId: string },
      params: Params<M>,
      now: number
    ) => Promise<Result<M>>
  ): void => {
    pages.register(method, async ({ device = "", now, params, person }) => {
      const wrong = paramsError(method, params) ?? limitError(method, params);
      if (wrong !== undefined) {
        throw new Refusal(wrong);
      }
      try {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- its shape was just checked
        const checked = (params ?? {}) as Params<M>;
        return await answer({ device, personId: person.id }, checked, now);
      } catch (error) {
        if (error instanceof AdministrationRefusal) {
          throw new Refusal(REFUSED[error.code](), error.code);
        }
        throw error;
      }
    });
  };

  on("myEmail", async (me, _params, now) => await mine.read(me, now));
  // The message names this server, never the device: its name is whatever its
  // person called it, and this goes to an address they only typed.
  on(
    "askMyEmail",
    async (me, { email }, now) =>
      await mine.ask({ ...me, email, from: product, lang: lang() }, now)
  );
  on("confirmMyEmail", async (me, { code }, now) => {
    const done = await mine.confirm(me, code, now);
    if (done.status === "done") {
      // After the answer: the page that asked knows by then that it was the one.
      setImmediate(() => {
        pages.tell({ type: "my_email" }, me.personId);
        // Any other invite waiting for the address is over.
        pages.tell({ type: "invites" });
      });
    }
    return done;
  });
}
