// The voice service (agentes-voice) as this server asks it for things
// (docs/adr/0015-porta-da-reuniao.md): a call's room, a short credential for
// one person, who is in it, and taking someone out. It is a separate program,
// reached by HTTP on a private network. Each request has a time limit, and what
// goes wrong says the status and nothing the service said.
import { setTimeout as wait } from "node:timers/promises";

import { voiceHint } from "../core/spoken";
import type { AgentRecord } from "../shared/agents";
import { lang } from "../shared/lang";
import { MediaError } from "./media-error";
import type { VoiceConfig } from "./voice-config";

// How a person goes by in a room. The service knows no other kind here.
const PERSON = "u:";
const REQUEST_MS = 4000;
// Long enough to reach LiveKit once: the next connection asks for another.
const CREDENTIAL_SECONDS = 60;
// Taking someone out, tried until it is confirmed or this has passed.
const OUT_MS = 5000;
const RETRY_MS = 250;

const GONE = new Set<unknown>(["call_not_found", "not_in_call"]);

type Fetch = typeof fetch;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

// Whether a 404 is the service's own word that the call, or the person in it, is
// not there. Anything else at its address answers 404 too, and must not pass for
// someone being out.
async function saysGone(answer: Response): Promise<boolean> {
  try {
    const body: unknown = await answer.json();
    return isRecord(body) && GONE.has(body.code);
  } catch {
    return false;
  }
}

const unexpected = (what: string): MediaError =>
  new MediaError(`The voice service gave an unexpected answer to ${what}`);

export class VoiceService {
  private readonly config: Pick<VoiceConfig, "service" | "token">;
  // Whose calls these are, for a service that more than one installation uses.
  private readonly installation: string;
  private readonly fetch: Fetch;

  constructor(
    config: Pick<VoiceConfig, "service" | "token">,
    installation: string,
    fetcher: Fetch = fetch
  ) {
    this.config = config;
    this.installation = installation;
    this.fetch = fetcher;
  }

  async open(callId: string): Promise<void> {
    const what = "make a room";
    const made = await this.ask(what, "POST", "", {
      callId,
      kind: "channel",
      orgId: this.installation,
    });
    if (made === undefined) {
      throw unexpected(what);
    }
  }

  // Has this agent come in, hear and speak. It takes a moment to: this only
  // asks. The service gives an agent the same voice every time.
  async bring(callId: string, agent: AgentRecord): Promise<void> {
    const what = "bring an agent into a room";
    const coming = await this.ask(what, "POST", `/${callId}/agents`, {
      agentId: agent.id,
      locale: lang(),
      look: "natural",
      name: agent.name.slice(0, 200),
      role: (agent.role ?? "").slice(0, 500),
      takenVoiceIds: [],
      voiceHint: voiceHint(agent.name),
      voiceId: null,
      voiceSource: "auto",
    });
    if (coming === undefined) {
      throw unexpected(what);
    }
  }

  // Has an agent say this once nobody speaks. The service takes it as done also
  // when the agent is not there.
  async say(callId: string, agentId: string, text: string): Promise<void> {
    const path = `/${callId}/agents/${encodeURIComponent(agentId)}/say`;
    await this.ask("have an agent speak", "POST", path, { text });
  }

  // Resolves only once there is no such room.
  async close(callId: string): Promise<void> {
    await this.ask("close a room", "DELETE", `/${callId}`);
    if ((await this.people(callId)) !== undefined) {
      throw unexpected("close a room");
    }
  }

  // The ids of who is in the room now. Undefined: there is no room.
  async people(
    callId: string,
    signal?: AbortSignal
  ): Promise<string[] | undefined> {
    const what = "say who is in a room";
    const path = `/${callId}/people`;
    const answer = await this.ask(what, "GET", path, undefined, signal);
    if (answer === undefined) {
      return undefined;
    }
    const body: unknown = await answer.json();
    if (!isRecord(body) || !Array.isArray(body.identities)) {
      throw unexpected(what);
    }
    return body.identities.flatMap((identity: unknown) =>
      typeof identity === "string" && identity.startsWith(PERSON)
        ? [identity.slice(PERSON.length)]
        : []
    );
  }

  // What lets this person into the room for the next minute, with their camera,
  // microphone and screen. With the screen the voice service also lets in the
  // computer's sound, which the page never sends. Undefined: there is no room.
  async credential(
    callId: string,
    person: { id: string; name: string }
  ): Promise<string | undefined> {
    const what = "give a credential";
    const answer = await this.ask(what, "POST", `/${callId}/tokens`, {
      identity: `${PERSON}${person.id}`,
      kind: "person",
      name: person.name.slice(0, 200),
      publish: { audio: true, screen: true, video: true },
      reopen: false,
      ttlSeconds: CREDENTIAL_SECONDS,
    });
    if (answer === undefined) {
      return undefined;
    }
    const body: unknown = await answer.json();
    if (!isRecord(body) || typeof body.token !== "string") {
      throw unexpected(what);
    }
    return body.token;
  }

  // Resolves only once the room doesn't have them. Asking twice is the same as
  // once, so it is asked again for a few seconds before it counts as failed.
  async putOut(callId: string, personId: string): Promise<void> {
    const what = "take someone out of a room";
    const path = `/${callId}/people/${encodeURIComponent(PERSON + personId)}`;
    const signal = AbortSignal.timeout(OUT_MS);
    let failure: unknown = unexpected(what);
    while (!signal.aborted) {
      try {
        // oxlint-disable-next-line no-await-in-loop -- one after the other
        await this.ask(what, "DELETE", path, undefined, signal);
        // oxlint-disable-next-line no-await-in-loop -- asked after taking them out
        const inside = await this.people(callId, signal);
        if (inside?.includes(personId) !== true) {
          return;
        }
      } catch (error) {
        failure = error;
      }
      // oxlint-disable-next-line no-await-in-loop -- the wait between two tries
      await wait(RETRY_MS);
    }
    throw failure;
  }

  // Undefined when the service doesn't know the call, or the person in it.
  private async ask(
    what: string,
    method: "DELETE" | "GET" | "POST",
    path: string,
    body?: object,
    signal?: AbortSignal
  ): Promise<Response | undefined> {
    const url = new URL(`/v1/calls${path}`, this.config.service);
    const limit = AbortSignal.timeout(REQUEST_MS);
    const answer = await this.fetch(url, {
      headers: {
        authorization: `Bearer ${this.config.token}`,
        "x-agentes-org": this.installation,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      method,
      redirect: "error",
      signal: signal === undefined ? limit : AbortSignal.any([signal, limit]),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (answer.ok) {
      return answer;
    }
    if (answer.status !== 404) {
      await answer.body?.cancel();
    } else if (await saysGone(answer)) {
      return undefined;
    }
    throw new MediaError(
      `The voice service answered ${answer.status} when asked to ${what}`
    );
  }
}
