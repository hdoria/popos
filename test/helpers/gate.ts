import { once } from "node:events";

// Closed until the test opens it, for good.
export class Gate {
  private readonly opened = new AbortController();

  open(): void {
    this.opened.abort();
  }

  async passed(): Promise<void> {
    if (!this.opened.signal.aborted) {
      await once(this.opened.signal, "abort");
    }
  }
}
