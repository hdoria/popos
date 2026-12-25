// Telling a person's devices of what arrived while the app is closed
// (docs/postgres-push.md). It hears of a message once it is written, finds in
// the database who is told and why, and sends each device one generic line. It
// never holds the chat, and a failure here changes nothing there.
import type { Lang } from "../../shared/lang";
import { inLang, L } from "../../shared/lang";
import type { PushNote, PushWhy } from "../../shared/push";
import type { NewMessage } from "../message-routing";
import { PushQueue } from "../web-push/queue";
import type { Attempt } from "../web-push/queue";
import { pushService } from "../web-push/send";
import type { PushSend } from "../web-push/send";
import type { PostgresPushDevices, PushTarget } from "./push-devices";

// A message just written. `viewing`: who has its conversation open now, which
// those with something to decide may have too.
export interface Arrival {
  message: Pick<NewMessage, "conversationId" | "id" | "threadId">;
  viewing: (personId: string) => boolean;
}

interface Options {
  // The name the person knows this installation by.
  brand: string;
  log: (line: string) => void;
  now?: () => number;
  send: PushSend;
}

const SAYS: Record<PushWhy, () => string> = {
  approval: () => L("core.push.approval"),
  direct: () => L("core.push.direct"),
  mention: () => L("core.push.mention"),
  message: () => L("core.push.message"),
  question: () => L("core.push.question"),
  reply: () => L("core.push.reply"),
};

export function noteOf(
  { conversationId, threadId }: Arrival["message"],
  why: PushWhy,
  { brand, lang }: { brand: string; lang: Lang }
): PushNote {
  return {
    again: why !== "message",
    body: inLang(lang, SAYS[why]),
    conversationId,
    tag: `${why}:${conversationId}`,
    title: brand,
    ...(threadId === undefined ? {} : { threadId }),
  };
}

export class PostgresPush {
  readonly #devices: PostgresPushDevices;
  readonly #options: Options;
  readonly #queue: PushQueue;
  #reading: Promise<void> = Promise.resolve();
  #stopping = false;

  constructor(devices: PostgresPushDevices, options: Options) {
    this.#devices = devices;
    this.#options = options;
    const { log, now } = options;
    this.#queue = new PushQueue({
      gaveUp: (code) => {
        log(`push: a service refused a notice (${code ?? "no answer"})`);
      },
      ...(now === undefined ? {} : { now }),
    });
  }

  // One message at a time is looked up, so a burst never takes the database's
  // connections from the chat.
  arrived(arrival: Arrival): void {
    this.#reading = this.#after(this.#reading, arrival);
  }

  // What was on its way ends before the database is closed.
  async stop(): Promise<void> {
    this.#stopping = true;
    await Promise.all([this.#reading, this.#queue.stop()]);
  }

  // Everything that arrived until now has left, or waits to be tried again.
  async idle(): Promise<void> {
    await this.#reading;
    await this.#queue.idle();
  }

  async #after(before: Promise<void>, arrival: Arrival): Promise<void> {
    await before;
    if (!this.#stopping) {
      await this.#tell(arrival);
    }
  }

  async #tell(arrival: Arrival): Promise<void> {
    const { message } = arrival;
    let targets: PushTarget[] = [];
    try {
      targets = await this.#devices.targets(message.id);
    } catch {
      this.#options.log("push: could not read whom a message is for");
    }
    for (const target of targets) {
      this.#queue.add(
        {
          key: this.#key(message, target),
          service: pushService(target.to.endpoint) ?? "",
        },
        async (signal, key) =>
          await this.#attempt(arrival, target, { key, signal })
      );
    }
  }

  // By its address, as the service knows it: a wait asked for one address is no
  // reason to hold what goes to the next one of the same device.
  #key(message: Arrival["message"], target: PushTarget): string {
    return `${target.to.endpoint} ${this.#note(message, target).tag}`;
  }

  #note(message: Arrival["message"], { lang, why }: PushTarget): PushNote {
    return noteOf(message, why, { brand: this.#options.brand, lang });
  }

  // Asked about each time: much can change while a notice waits.
  async #attempt(
    { message, viewing }: Arrival,
    target: PushTarget,
    { key, signal }: { key: string; signal: AbortSignal }
  ): ReturnType<Attempt> {
    if (viewing(target.personId)) {
      return undefined;
    }
    const now = await this.#devices.still(message, target);
    if (now === undefined) {
      return undefined;
    }
    // Another reason meanwhile: what the service asked for the others with that
    // one holds for it too, and it gives way to a newer one still to leave.
    const its = this.#key(message, now);
    if (its !== key) {
      return { key: its, status: "moved" };
    }
    const { keyHash, to } = now;
    const note = this.#note(message, now);
    const sent = await this.#options.send(
      to,
      { tag: note.tag, text: JSON.stringify(note), urgent: note.again },
      signal
    );
    if (sent.status === "gone") {
      await this.#devices.forget(keyHash, to.endpoint);
    }
    return sent;
  }
}
