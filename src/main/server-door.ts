// What the desktop app says to a server's door (src/server/sign-in-http.ts,
// src/server/index.ts joinPage), and what it takes from the answers. Nothing
// here knows Electron, so a test can talk to a real server.
import { displayNameProblem } from "../shared/product";

const TIMEOUT = 15_000;
const KEY = /^[\w-]{16,256}$/u;
const FLOW = /^[\w-]{16,256}$/u;

export interface Hello {
  email: boolean;
  name: string;
}
export interface InviteWords {
  about?: string;
  by?: string;
  // What they come in as, in the words of the server.
  joinsAs?: string;
  name?: string;
}
interface Device {
  name: string;
  platform: string;
}

export type Asked =
  | { flow?: string; resendIn: number; status: "sent" }
  | { retryIn: number; status: "limited" }
  | { status: "bad-email" | "no-email" | "unreachable" };
export type Used =
  | { flow: string; invite: InviteWords; status: "join" }
  | { key: string; status: "in" }
  | { left: number; status: "wrong" }
  | { status: "gone" | "unreachable" };
export type Joined =
  | { key: string; status: "in" }
  | { message?: string; status: "refused" }
  | { status: "unreachable" };
// Another invite waits for them now, to be read before the next yes.
export interface Changed {
  flow: string;
  invite: InviteWords;
  status: "changed";
}

type Answer = Partial<Record<string, unknown>>;

const textOf = (value: unknown, max: number): string | undefined =>
  typeof value === "string" && value.trim() !== ""
    ? value.trim().slice(0, max)
    : undefined;
const secondsOf = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : 0;

function inviteOf(sent: unknown): InviteWords | undefined {
  if (typeof sent !== "object" || sent === null || !("role" in sent)) {
    return undefined;
  }
  const { about, by, joinsAs, name }: Answer = { ...sent };
  const words = {
    about: textOf(about, 200),
    by: textOf(by, 60),
    joinsAs: textOf(joinsAs, 300),
    name: textOf(name, 60),
  };
  return {
    ...(words.about === undefined ? {} : { about: words.about }),
    ...(words.by === undefined ? {} : { by: words.by }),
    ...(words.joinsAs === undefined ? {} : { joinsAs: words.joinsAs }),
    ...(words.name === undefined ? {} : { name: words.name }),
  };
}

export class ServerDoor {
  readonly origin: string;
  readonly #device: Device;
  readonly #fetcher: typeof fetch;

  constructor(origin: string, device: Device, fetcher: typeof fetch = fetch) {
    this.origin = origin;
    this.#device = device;
    this.#fetcher = fetcher;
  }

  // Unset: no answer. The address is the person's own pick, so a server that
  // sends the app somewhere else is not followed there.
  async #call(
    path: string,
    sent?: Record<string, string | undefined>
  ): Promise<{ body: Answer; status: number } | undefined> {
    try {
      const response = await this.#fetcher(`${this.origin}${path}`, {
        ...(sent ? { body: JSON.stringify(sent), method: "POST" } : {}),
        headers: {
          accept: "application/json",
          ...(sent ? { "content-type": "application/json" } : {}),
        },
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT),
      });
      const text = await response.text();
      const { status } = response;
      try {
        const body: unknown = JSON.parse(text);
        const isRecord = typeof body === "object" && body !== null;
        return { body: isRecord ? { ...body } : {}, status };
      } catch {
        return { body: {}, status };
      }
    } catch {
      return undefined;
    }
  }

  // Whose server answers there: undefined when none does, false when what
  // answers isn't one of ours.
  async hello(): Promise<Hello | false | undefined> {
    const answer = await this.#call("/sign-in");
    if (!answer) {
      return undefined;
    }
    const { email, name, server } = answer.body;
    if (
      answer.status !== 200 ||
      server !== "popos" ||
      typeof name !== "string" ||
      displayNameProblem(name, "name", 40) !== undefined
    ) {
      return false;
    }
    return { email: email === true, name };
  }

  async ask(email: string, lang: string, flow?: string): Promise<Asked> {
    const { platform } = this.#device;
    const answer = await this.#call("/sign-in", {
      do: "email",
      email,
      flow,
      lang,
      platform,
    });
    if (answer?.status === 200) {
      const { flow: sent, resendIn } = answer.body;
      return {
        ...(typeof sent === "string" && FLOW.test(sent) ? { flow: sent } : {}),
        resendIn: secondsOf(resendIn),
        status: "sent",
      };
    }
    if (answer?.status === 429) {
      return { retryIn: secondsOf(answer.body.retryIn), status: "limited" };
    }
    if (answer?.body.error === "email") {
      return { status: "bad-email" };
    }
    return {
      status: answer?.body.error === "no-email" ? "no-email" : "unreachable",
    };
  }

  async use(flow: string, code: string, lang: string): Promise<Used> {
    const answer = await this.#call("/sign-in", {
      code,
      do: "code",
      flow,
      lang,
      ...this.#device,
    });
    const { error, flow: next, join, key, left } = answer?.body ?? {};
    if (typeof key === "string" && KEY.test(key)) {
      return { key, status: "in" };
    }
    const invite = inviteOf(join);
    if (invite) {
      return {
        flow: typeof next === "string" && FLOW.test(next) ? next : flow,
        invite,
        status: "join",
      };
    }
    if (error === "code") {
      return { left: secondsOf(left), status: "wrong" };
    }
    return { status: error === "gone" ? "gone" : "unreachable" };
  }

  static #joined(
    answer: { body: Answer; status: number } | undefined,
    message: unknown
  ): Joined {
    const key = answer?.body.key;
    if (typeof key === "string" && KEY.test(key)) {
      return { key, status: "in" };
    }
    if (answer?.status !== 400 && answer?.status !== 429) {
      return { status: "unreachable" };
    }
    const said = textOf(message, 300);
    return {
      ...(said === undefined ? {} : { message: said }),
      status: "refused",
    };
  }

  // The name of someone whose email had an invite waiting.
  async join(
    flow: string,
    person: string,
    about: string,
    lang: string
  ): Promise<Changed | Joined> {
    const answer = await this.#call("/sign-in", {
      about,
      do: "join",
      flow,
      lang,
      person,
      ...this.#device,
    });
    const { error, flow: next, join, message } = answer?.body ?? {};
    const invite = inviteOf(join);
    if (
      error === "changed" &&
      invite &&
      typeof next === "string" &&
      FLOW.test(next)
    ) {
      return { flow: next, invite, status: "changed" };
    }
    return ServerDoor.#joined(answer, message);
  }

  // An invite's own code (its link). Reading it spends nothing.
  async invite(
    code: string,
    lang: string
  ): Promise<InviteWords | false | undefined> {
    const answer = await this.#call(
      `/?${String(new URLSearchParams({ invite: code, lang }))}`
    );
    // Too many guesses from this network: it may work in a while.
    return answer && answer.status !== 429
      ? (inviteOf(answer.body) ?? false)
      : undefined;
  }

  async joinInvite(
    code: string,
    name: string,
    about: string,
    lang: string
  ): Promise<Joined> {
    const answer = await this.#call("/join", { about, code, lang, name });
    return ServerDoor.#joined(answer, answer?.body.error);
  }
}
