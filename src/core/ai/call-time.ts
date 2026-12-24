// How long whoever asked a model waits for it. A subscription answers one call
// at a time, so a call may wait for its turn behind one that thinks for long:
// that time is apart from its own, and has its own limit over all its calls.
import { once } from "node:events";

import { AGENT_LIMITS } from "../../shared/agents";
import { EFFORT_NEEDS } from "../../shared/effort";
import type { AgentService, ReplyOutcome, ReplyRequest } from "./service";

export class CallTime {
  // How long it has waited for its turn, so far.
  waited = 0;
  private readonly longestWait: number;
  private readonly over: () => void;
  private own?: () => number;
  private since?: number;
  private timer?: NodeJS.Timeout;

  constructor(longestWait: number, over: () => void) {
    this.longestWait = longestWait;
    this.over = over;
  }

  // A call begins, with what `own` says is left of its own time.
  start(own: () => number): void {
    this.own = own;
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
    this.waited += Date.now() - (this.since ?? Date.now());
    this.since = undefined;
    this.within(this.own());
  };

  end(): void {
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

// One question to a model, and its answer or its end in time. Whoever asks only
// once asks here, so that no call has a limit without a wait of its own.
export async function askOnce(
  service: AgentService,
  request: Omit<ReplyRequest, "waits">,
  signal?: AbortSignal
): Promise<ReplyOutcome> {
  const { timeoutMs } = AGENT_LIMITS;
  const late = new AbortController();
  const time = new CallTime(timeoutMs * EFFORT_NEEDS.high.times, () => {
    late.abort();
  });
  const over =
    signal === undefined ? late.signal : AbortSignal.any([signal, late.signal]);
  // Whatever the service does with its signal.
  const stopped = async (): Promise<ReplyOutcome> => {
    await once(over, "abort");
    return { ok: false, reason: "timeout" };
  };
  const from = Date.now();
  time.start(() => from + time.waited + timeoutMs - Date.now());
  try {
    return await Promise.race([
      service.reply({ ...request, waits: time.waits }, over),
      stopped(),
    ]);
  } finally {
    time.end();
  }
}
