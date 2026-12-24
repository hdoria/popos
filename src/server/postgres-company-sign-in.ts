// The company's account (docs/adr/0014) as a signed-in page asks for it: the
// owner connects the provider, and each person links or unlinks their own.
// Linking itself happens at the provider's page (company-sign-in-http.ts): here
// the page only gets the ticket that starts it.
import type { PostgresCompanySignIn } from "../core/postgres/company-sign-in";
import type { MyDevice } from "../core/postgres/my-email";
import { Refusal } from "../core/postgres/refusal";
import { AdministrationRefusal } from "../shared/administration";
import type { Method, Params, Result } from "../shared/rpc";
import { limitError, paramsError } from "../shared/rpc-shapes";
import type { PostgresChatPages } from "./postgres-chat";
import { REFUSED } from "./postgres-people";

type CompanyMethod =
  | "companySignIn"
  | "connectCompanySignIn"
  | "disconnectCompanySignIn"
  | "linkCompanyAccount"
  | "myCompanyAccount"
  | "unlinkCompanyAccount";
type Pages = Pick<PostgresChatPages, "register" | "tell">;

export function serveCompanySignIn(
  pages: Pages,
  company: PostgresCompanySignIn
): void {
  const on = <M extends CompanyMethod & Method>(
    method: M,
    answer: (me: MyDevice, params: Params<M>) => Promise<Result<M>>
  ): void => {
    pages.register(method, async ({ device = "", params, person }) => {
      const wrong = paramsError(method, params) ?? limitError(method, params);
      if (wrong !== undefined) {
        throw new Refusal(wrong);
      }
      try {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- its shape was just checked
        const checked = (params ?? {}) as Params<M>;
        return await answer({ device, personId: person.id }, checked);
      } catch (error) {
        if (error instanceof AdministrationRefusal) {
          throw new Refusal(REFUSED[error.code](), error.code);
        }
        throw error;
      }
    });
  };
  // Whether it is offered changes on everyone's profile.
  const changed = (): void => {
    pages.tell({ type: "company_sign_in" });
  };

  on("companySignIn", async (me) => await company.settings(me.personId));
  on("connectCompanySignIn", async (me, params) => {
    await company.connect(me.personId, params);
    changed();
    return await company.settings(me.personId);
  });
  on("disconnectCompanySignIn", async (me) => {
    await company.disconnect(me.personId);
    changed();
  });
  on("myCompanyAccount", async (me) => await company.mine(me.personId));
  on("linkCompanyAccount", async (me) => {
    const { offered } = await company.mine(me.personId);
    // The page there says it is off, if it is by now.
    const ticket = offered ? company.ticket(me) : "";
    return {
      path: `./sign-in/company?link=${encodeURIComponent(ticket)}`,
    };
  });
  on("unlinkCompanyAccount", async (me) => {
    await company.unlink(me.personId);
    pages.tell({ type: "company_sign_in" }, me.personId);
  });
}
