// The app's first screen (docs/adr/0013): where the server is, the person's
// email, the code sent to it, and their name when an invite waits. This keeps
// where they are and talks to the server; the page (connect-page.ts) only draws
// what `view` says, and never sees a key or the secret its request goes by.
import { L } from "../shared/lang";
import type { Lang } from "../shared/lang";
import { typedServer } from "../shared/server-address";
import { serverName } from "../shared/servers";
import { signInEmail } from "../shared/sign-in-email";
import { stepView } from "./door-view";
import type { DoorView, JoinProof, Step } from "./door-view";
import type { InviteWords, ServerDoor } from "./server-door";

export interface DoorDeps {
  // Tells the page to draw again: something changed that it didn't ask for.
  changed: () => void;
  // Unset when this computer has nowhere safe to keep a key.
  canKeep: () => boolean;
  door: (origin: string) => ServerDoor;
  // Seals the key and opens the server.
  keep: (origin: string, key: string) => Promise<unknown>;
  lang: () => Lang;
  // The address this app was made for, when there is one.
  server: () => string | undefined;
}

export type DoorAction = Partial<
  Record<"about" | "address" | "code" | "do" | "email" | "person", string>
>;

const noAnswer = (): string => L("main.door.noAnswer");
const deadInvite = (): string =>
  `${L("shared.invite.deadTitle")}. ${L("shared.invite.deadText")}`;
const minutes = (seconds: number): number => Math.ceil(seconds / 60);

export class Door {
  readonly #deps: DoorDeps;
  #error: string | undefined;
  #server: { door: ServerDoor; name?: string } | undefined;
  #step: Step;
  // Counts what the person set out to do: an answer to something they left
  // behind changes nothing.
  #turn = 0;

  constructor(deps: DoorDeps) {
    this.#deps = deps;
    this.#step = { address: "", at: "address" };
    this.restart();
  }

  // From the start: at the address the app was made for, or asking for one.
  restart(): void {
    const origin = this.#deps.server();
    this.#server =
      origin === undefined ? undefined : { door: this.#deps.door(origin) };
    this.#go(
      origin === undefined
        ? { address: "", at: "address" }
        : { at: "email", email: "" }
    );
  }

  #go(step: Step, error?: string): void {
    this.#turn += 1;
    this.#step = step;
    this.#error = error;
  }

  // ---------- what the person did ----------

  async act(action: DoorAction): Promise<DoorView> {
    const step = this.#step;
    const { do: what } = action;
    this.#error = undefined;
    if (what === "elsewhere") {
      const typed = this.#server?.door.origin;
      this.#go({
        address: typed === undefined ? "" : serverName(typed),
        at: "address",
      });
    } else if (what === "change") {
      this.#go({ at: "email", email: step.at === "code" ? step.email : "" });
    } else if (what === "address") {
      await this.#address(action.address ?? "");
    } else if (what === "email") {
      await this.#ask(action.email ?? "");
    } else if (what === "resend" && step.at === "code") {
      await this.#ask(step.email, step);
    } else if (what === "code" && step.at === "code") {
      await this.#code(step, action.code ?? "");
    } else if (what === "join" && step.at === "join") {
      await this.#join(step, action);
    }
    return this.view();
  }

  // An invite's link, after the person agreed to its server: their name is all
  // that's missing. Reading the invite spends nothing.
  async openInvite(origin: string, code: string): Promise<void> {
    const door = this.#deps.door(origin);
    this.#turn += 1;
    const turn = this.#turn;
    const invite = await door.invite(code, this.#deps.lang());
    if (turn !== this.#turn) {
      return;
    }
    if (typeof invite === "object") {
      this.#server = { door };
      this.#toJoin(invite, { code });
    } else {
      this.restart();
      this.#error = invite === undefined ? noAnswer() : deadInvite();
    }
    this.#deps.changed();
  }

  #toJoin(
    { about = "", name = "", ...invite }: InviteWords,
    proof: JoinProof,
    changed = false
  ): void {
    const typed = { about, person: name };
    this.#go({ ...invite, at: "join", changed, proof, typed });
  }

  async #address(typed: string): Promise<void> {
    const origin = typedServer(typed);
    if (origin === undefined) {
      this.#go({ address: typed, at: "address" }, L("main.door.badAddress"));
      return;
    }
    this.#go({ address: typed, at: "address" });
    const door = this.#deps.door(origin);
    if (await this.#knows(door)) {
      this.#go({ at: "email", email: "" });
    }
  }

  // Whether a server of ours answers there and takes emails. Says why not.
  async #knows(door: ServerDoor): Promise<boolean> {
    const turn = this.#turn;
    const hello = await door.hello();
    if (turn !== this.#turn) {
      return false;
    }
    if (typeof hello !== "object") {
      this.#error =
        hello === undefined
          ? noAnswer()
          : L("main.door.notOurs", { host: serverName(door.origin) });
      return false;
    }
    this.#server = { door, name: hello.name };
    if (!hello.email) {
      this.#go({ at: "no-email" });
    }
    return hello.email;
  }

  async #ask(typed: string, from?: Extract<Step, { at: "code" }>) {
    const email = signInEmail(typed);
    if (email === undefined) {
      this.#go({ at: "email", email: typed }, L("shared.signIn.badEmail"));
      return;
    }
    if (!this.#deps.canKeep()) {
      this.#go(
        { at: "email", email },
        `${L("main.servers.thisAccessCantBeKeptSafely")}. ${L("main.servers.systemsPasswordStoreIsnt")}`
      );
      return;
    }
    const server = this.#server;
    if (!server) {
      return;
    }
    // Kept on screen as typed while the server answers.
    this.#go(from ?? { at: "email", email });
    if (server.name === undefined && !(await this.#knows(server.door))) {
      return;
    }
    const turn = this.#turn;
    const asked = await server.door.ask(email, this.#deps.lang(), from?.flow);
    if (turn !== this.#turn) {
      return;
    }
    if (asked.status === "sent") {
      const flow = asked.flow ?? from?.flow;
      this.#go({
        at: "code",
        email,
        ...(flow === undefined ? {} : { flow }),
        resendAt: Date.now() + asked.resendIn * 1000,
      });
    } else if (asked.status === "no-email") {
      this.#go({ at: "no-email" });
    } else if (asked.status === "limited") {
      this.#error = L("shared.signIn.limited", {
        minutes: minutes(asked.retryIn),
      });
    } else {
      this.#error =
        asked.status === "bad-email" ? L("shared.signIn.badEmail") : noAnswer();
    }
  }

  async #code(step: Extract<Step, { at: "code" }>, code: string) {
    const door = this.#server?.door;
    if (!door || step.flow === undefined) {
      this.#go({ at: "email", email: step.email }, L("shared.signIn.late"));
      return;
    }
    const turn = this.#turn;
    const used = await door.use(step.flow, code, this.#deps.lang());
    // Left behind while the server answered: a key that came is still theirs.
    if (used.status === "in") {
      await this.#in(door, used.key);
      return;
    }
    if (turn !== this.#turn) {
      return;
    }
    if (used.status === "join") {
      this.#toJoin(used.invite, { flow: used.flow });
    } else if (used.status === "unreachable") {
      this.#error = noAnswer();
    } else if (used.status === "wrong" && used.left > 0) {
      this.#error = L("shared.signIn.wrongCode", { left: used.left });
    } else {
      const why =
        used.status === "wrong"
          ? L("shared.signIn.noTriesLeft")
          : L("shared.signIn.late");
      this.#go({ at: "email", email: step.email }, why);
    }
  }

  async #join(
    step: Extract<Step, { at: "join" }>,
    { about = "", person = "" }: DoorAction
  ): Promise<void> {
    const door = this.#server?.door;
    if (!door) {
      return;
    }
    const { proof } = step;
    // Kept on screen as typed while the server answers.
    this.#go({ ...step, typed: { about, person } });
    const turn = this.#turn;
    const lang = this.#deps.lang();
    const joined =
      "code" in proof
        ? await door.joinInvite(proof.code, person, about, lang)
        : await door.join(proof.flow, person, about, lang);
    if (joined.status === "in") {
      await this.#in(door, joined.key);
      return;
    }
    if (turn !== this.#turn) {
      return;
    }
    if (joined.status === "changed") {
      this.#toJoin(
        { ...joined.invite, about, name: person },
        { flow: joined.flow },
        true
      );
    } else {
      this.#error =
        joined.status === "refused"
          ? (joined.message ?? deadInvite())
          : noAnswer();
    }
  }

  async #in(door: ServerDoor, key: string): Promise<void> {
    this.restart();
    await this.#deps.keep(door.origin, key);
  }

  // ---------- what the page draws ----------

  view(): DoorView {
    const origin = this.#server?.door.origin;
    const shown = stepView(this.#step, this.#server?.name);
    return {
      ...shown,
      ...(this.#error === undefined ? {} : { error: this.#error }),
      ...(origin === undefined || this.#step.at === "address"
        ? {}
        : { host: serverName(origin) }),
    };
  }
}
