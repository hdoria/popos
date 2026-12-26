// How long whoever asked a model waits for it. A subscription answers one call
// at a time, so a call may wait for its turn behind one that thinks for long:
// that time is apart from its own, and has its own limit over all its calls.
import { once } from "node:events";

import { AGENT_LIMITS } from "../../shared/agents";
import { EFFORT_NEEDS } from "../../shared/effort";
import type { AgentService, ReplyOutcome, ReplyRequest } from "./service";

// The longest a call may think for, however much it is asked to.
export const callLimit = ({ timeoutMs }: { timeoutMs: number }): number =>
  timeoutMs * EFFORT_NEEDS.high.times;

// The longest whoever asks waits for its turn, in all: the time for every other
// answer that runs to go ahead of it once, each with its longest call.
export const waitLimit = (limits: {
  running: number;
  timeoutMs: number;
}): number => callLimit(limits) * Math.max(1, limits.running - 1);

export class CallTime {
  // How long it has waited for its turn, so far, and the longest of those waits.
  waited = 0;
  longestTurn = 0;
  // The longest a call took, without its wait.
  slowest = 0;
  private readonly longestWait: number;
  private readonly over: () => void;
  private own?: () => number;
  // When the call in hand began, had it never waited.
  private began = 0;
  private since?: number;
  private timer?: NodeJS.Timeout;

  constructor(longestWait: number, over: () => void) {
    this.longestWait = longestWait;
    this.over = over;
  }

  // A call begins, with what `own` says is left of its own time.
  start(own: () => number): void {
    this.own = own;
    this.began = Date.now() - this.waited;
    this.within(own());
  }

  // What ReplyRequest.waits tells. After the call ended, nothing.
  readonly waits = (waiting: boolean): void => {
    if (this.own === undefined) {
      return;
    }
    if (waiting) {
      this.since = Date.now();
      this.within(this.longestWait - this.waited);
      return;
    }
    const turn = Date.now() - (this.since ?? Date.now());
    this.waited += turn;
    this.longestTurn = Math.max(this.longestTurn, turn);
    this.since = undefined;
    this.within(this.own());
  };

  // What `own` says changed. While it waits for its turn, that counts later.
  again(): void {
    if (this.own !== undefined && this.since === undefined) {
      this.within(this.own());
    }
  }

  end(): void {
    const took = (this.since ?? Date.now()) - this.waited - this.began;
    this.slowest = Math.max(this.slowest, took);
    this.since = undefined;
    this.own = undefined;
    clearTimeout(this.timer);
  }

  private within(ms: number): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(this.over, ms);
    // As with AbortSignal.timeout, nobody stays up for it alone.
    this.timer.unref();
  }
}

type Question = Omit<ReplyRequest, "waits">;

// `said`: its first word came. `late`: its own time ended before the answer.
interface Asked {
  late: boolean;
  outcome: ReplyOutcome;
  said: boolean;
}

// `firstWordMs`: how much of its own time it has until its first word.
async function ask(
  service: AgentService,
  request: Question,
  signal?: AbortSignal,
  firstWordMs?: number
): Promise<Asked> {
  const { timeoutMs } = AGENT_LIMITS;
  const late = new AbortController();
  const time = new CallTime(waitLimit(AGENT_LIMITS), () => {
    late.abort();
  });
  const over =
    signal === undefined ? late.signal : AbortSignal.any([signal, late.signal]);
  // Whatever the service does with its signal.
  const stopped = async (): Promise<ReplyOutcome> => {
    await once(over, "abort");
    return { ok: false, reason: "timeout" };
  };
  let said = false;
  const wrote = (text: string): void => {
    if (!said) {
      said = true;
      time.again();
    }
    request.wrote?.(text);
  };
  const from = Date.now();
  time.start(() => {
    const most = said ? timeoutMs : (firstWordMs ?? timeoutMs);
    return from + time.waited + most - Date.now();
  });
  try {
    const outcome = await Promise.race([
      service.reply(
        {
          ...request,
          waits: time.waits,
          ...(request.wrote === undefined ? {} : { wrote }),
        },
        over
      ),
      stopped(),
    ]);
    return { late: late.signal.aborted, outcome, said };
  } finally {
    time.end();
  }
}

// One question to a model, and its answer or its end in time. Whoever asks only
// once asks here, so that no call has a limit without a wait of its own.
export async function askOnce(
  service: AgentService,
  request: Question,
  signal?: AbortSignal
): Promise<ReplyOutcome> {
  const { outcome } = await ask(service, request, signal);
  return outcome;
}

// How long a call has of its own time for its first word, and how long whoever
// listens waits for one in all, its turn and another try included.
export interface Listening {
  firstWordMs: number;
  silenceMs: number;
}

// The same for someone who listens for the answer. One that doesn't start in its
// own time is asked once more. A subscription starts its program for each call,
// and Codex was seen to take 12 seconds to its first word: asked again it would only
// start over, so it has all the time whoever listens waits.
export async function askAloud(
  service: AgentService,
  request: Question & Required<Pick<ReplyRequest, "wrote">>,
  limits: Listening,
  signal: AbortSignal
): Promise<Omit<Asked, "late">> {
  const silence = new AbortController();
  const timer = setTimeout(() => {
    silence.abort();
  }, limits.silenceMs);
  const over = AbortSignal.any([signal, silence.signal]);
  const heard: Question = {
    ...request,
    wrote: (text) => {
      clearTimeout(timer);
      request.wrote(text);
    },
  };
  const firstWordMs =
    service.account === undefined ? limits.firstWordMs : undefined;
  const attempt = async (): Promise<Asked> =>
    await ask(service, heard, over, firstWordMs);
  try {
    const first = await attempt();
    const again =
      first.late && !first.said && !first.outcome.ok && !over.aborted;
    const { late, outcome, said } = again ? await attempt() : first;
    // Ended here, whatever the service calls it.
    return !outcome.ok && (late || silence.signal.aborted)
      ? { outcome: { ...outcome, reason: "timeout" }, said }
      : { outcome, said };
  } finally {
    clearTimeout(timer);
  }
}
