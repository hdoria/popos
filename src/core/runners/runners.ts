// Every runner of an installation, by the id its key was made with.
import type { BoxKind } from "../../runner/protocol.ts";
import type { BoxStanding, JobProblem } from "../../runner/wire.ts";
import { RunnerLine } from "./line.ts";

const NEWS_MS = 300;

export class Runners {
  // Told when one comes, goes, or says something new of its boxes, once for all
  // that happens in a moment: a link says what it likes, as often as it likes.
  changed?: () => void;
  private readonly lines = new Map<string, RunnerLine>();
  // No id is ever given twice.
  private readonly removed = new Set<string>();
  private soon: NodeJS.Timeout | undefined;
  // The server is on its way out, and holds no link's question any more.
  stopped = false;

  line(id: string): RunnerLine {
    const there = this.lines.get(id);
    if (there !== undefined) {
      return there;
    }
    const line = new RunnerLine(() => {
      this.tell();
    });
    this.lines.set(id, line);
    return line;
  }

  // Connected ones, the one with the most room first.
  withRoom(kind: BoxKind): [string, RunnerLine][] {
    return [...this.lines]
      .filter(([, line]) => line.connected && line.free(kind) > 0)
      .toSorted(([, a], [, b]) => b.free(kind) - a.free(kind));
  }

  // Whether there is one that may be used, busy or not.
  has(kind: BoxKind): boolean {
    return this.standings(kind).has("closed");
  }

  // Why none of them has room.
  without(kind: BoxKind): JobProblem {
    if (this.has(kind)) {
      return "taken";
    }
    return this.standings(kind).has("open") ? "unsafe" : "away";
  }

  // Its key opens nothing any more: whatever was open there ends.
  drop(id: string): void {
    this.removed.add(id);
    this.lines.get(id)?.end();
    this.lines.delete(id);
  }

  // Also for whoever found its key just before.
  dropped(id: string): boolean {
    return this.removed.has(id);
  }

  stop(): void {
    this.stopped = true;
    for (const id of this.lines.keys()) {
      this.drop(id);
    }
    clearTimeout(this.soon);
    this.soon = undefined;
  }

  private standings(kind: BoxKind): Set<BoxStanding> {
    return new Set(
      [...this.lines.values()]
        .flatMap(({ boxes }) => boxes)
        .filter((box) => box.kind === kind)
        .map((box) => box.standing)
    );
  }

  private tell(): void {
    this.soon ??= setTimeout(() => {
      this.soon = undefined;
      this.changed?.();
    }, NEWS_MS);
  }
}
