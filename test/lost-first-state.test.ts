// The app opening while the network loses its first state. The page's bridge
// starts the page over (startOver in src/server/index.ts, tested in
// test/web-shim.test.ts), so the opening it cut short is no error of the page.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const LOST = { transport: 0 };
const REFUSED = { error: "Your access changed" };

type Heard = (event: unknown) => void;

const open = async (answer: object): Promise<{ ready: boolean }> => {
  let heard: Heard | undefined;
  const port = {
    onmessage: (_message: { data: object }): void => {
      throw new Error("The app didn't listen to the port");
    },
    postMessage: ({ id }: { id: number }): void => {
      queueMicrotask(() => {
        port.onmessage({ data: { id, ...answer } });
      });
    },
  };
  const page = {
    addEventListener: (_type: string, listener: Heard): void => {
      heard = listener;
    },
    removeEventListener: (): void => {},
    tucano: {
      connect: (): void => {
        queueMicrotask(() => {
          heard?.({ data: "core:port", ports: [port], source: page });
        });
      },
      onNavigate: (): void => {},
      viewing: (): void => {},
    },
  };
  vi.stubGlobal("window", page);
  const store = await import("../src/renderer/src/store");
  await store.start();
  return store.getState();
};

describe("the app's first state", () => {
  beforeEach(() => {
    vi.resetModules();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("is no error of the page when the network loses it", async () => {
    await expect(open(LOST)).resolves.toMatchObject({ ready: false });
  });

  it("still says so when the server refuses it", async () => {
    await expect(open(REFUSED)).rejects.toThrow(REFUSED.error);
  });
});
