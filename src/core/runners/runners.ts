// Every runner of an installation, by the id its key was made with.
import type { BoxKind } from "../../runner/protocol.ts";
import { RunnerLine } from "./line.ts";

export class Runners {
  // Told when one comes, goes, or says something new of its boxes.
  changed?: () => void;
  private readonly lines = new Map<string, RunnerLine>();

  line(id: string): RunnerLine {
    const there = this.lines.get(id);
    if (there !== undefined) {
      return there;
    }
    const line = new RunnerLine(() => this.changed?.());
    this.lines.set(id, line);
    return line;
  }

  // Connected ones, the one with the most room first.
  withRoom(kind: BoxKind): string[] {
    return [...this.lines]
      .filter(([, line]) => line.connected && line.free(kind) > 0)
      .toSorted(([, a], [, b]) => b.free(kind) - a.free(kind))
      .map(([id]) => id);
  }

  // Its key opens nothing any more: whatever was open there ends.
  drop(id: string): void {
    this.lines.get(id)?.end();
    this.lines.delete(id);
  }

  stop(): void {
    for (const id of this.lines.keys()) {
      this.drop(id);
    }
  }
}
