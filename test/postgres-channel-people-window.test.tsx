// Who reads a channel, from the window to the database (docs/postgres-channels.md#who-reads-a-channel): Ana's page is
// the real one, with the channel's window or Leve's sheet of the group open, and the server is PostgreSQL. What others
// do meanwhile reaches her page as it does in the browser. Real PostgreSQL in Docker: only with POSTGRES_PROOF=1.
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { parseHTML } from "linkedom";
import { Pool } from "pg";
import { act } from "react";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { PostgresChannels } from "../src/core/postgres/channels";
import { PostgresChat } from "../src/core/postgres/chat";
import { answerRpc } from "../src/core/postgres/server-messages";
import { L, setLang } from "../src/shared/lang";
import type { CoreEvent } from "../src/shared/rpc";
import type { Conversation } from "../src/shared/types";
import {
  cleanProof,
  connection,
  defaultRevocations,
  discardRevocations,
  loadProof,
  prepareProof,
  revocationsOf,
  startInstallation,
} from "./helpers/postgres-proof";

const { document, window } = parseHTML(
  '<html><body><div id="root"></div></body></html>'
);
const nothing = (): void => undefined;
Object.assign(globalThis, {
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
  Node: window.Node,
  ResizeObserver: class {
    disconnect = nothing;
    observe = nothing;
    unobserve = nothing;
  },
  cancelAnimationFrame: clearTimeout,
  document,
  localStorage: { getItem: () => null, removeItem: nothing, setItem: nothing },
  matchMedia: () => ({
    addEventListener: nothing,
    matches: false,
    removeEventListener: nothing,
  }),
  requestAnimationFrame: (run: () => void) => setTimeout(run, 0),
  window,
});
Object.assign(document, { oninput: null });
Object.assign(window, {
  innerHeight: 800,
  innerWidth: 1200,
  tucano: { onNavigate: nothing, viewing: nothing },
});

const ANA = { id: "ana" };
const BRUNO = { id: "bruno" };
const NAMES = { ana: "Ana", bruno: "Bruno", carla: "Carla", davi: "Davi" };

// What the web server adds to the chat's opening, empty here.
const REST = {
  approvals: [],
  artifacts: [],
  browsers: [],
  computers: [],
  connectors: [],
  memories: [],
  routines: [],
  settings: { language: "en", theme: "system" },
  skills: [],
};

let emit: (event: CoreEvent) => void = nothing;
// What Ana's page asks of her server.
const rpc = vi.fn<(method: string, params: unknown) => Promise<unknown>>();
vi.mock(import("../src/renderer/src/rpc"), async (original) => {
  const real = await original();
  return {
    ...real,
    // oxlint-disable-next-line no-unsafe-type-assertion -- the server's own answer
    call: (async (method: string, params: unknown) =>
      await rpc(method, params)) as typeof real.call,
    connect: async (apply) => {
      emit = apply;
      await Promise.resolve();
    },
    disconnect: nothing,
  };
});

const { createRoot } = await import("react-dom/client");
const store = await import("../src/renderer/src/store");
const { Dialogs } = await import("../src/renderer/src/components/Dialogs");
const { GroupTalk } =
  await import("../src/renderer/src/components/leve/team/Group");

const at = document.querySelector<HTMLElement>("#root");
if (at === null) {
  throw new Error("no root");
}
let root: ReturnType<typeof createRoot>;
const settle = async (work: () => unknown): Promise<void> => {
  await act(async () => {
    await work();
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
  });
};
// In the window or sheet that is open, over the page.
const button = (label: string): HTMLButtonElement => {
  const within = document.querySelector('[role="dialog"]') ?? document;
  const found = [...within.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => (b.textContent ?? "").includes(label)
  );
  if (found === undefined) {
    throw new Error(`no button ${label}`);
  }
  return found;
};
const click = async (label: string): Promise<void> => {
  await settle(() => {
    button(label).dispatchEvent(new window.Event("click", { bubbles: true }));
  });
};

const channel = (id: string): Conversation | undefined =>
  store.getState().conversations.find((c) => c.id === id);

const inWindow = {
  name: "the channel's window",
  open: async (id: string) => {
    await settle(() => {
      store.openDialog({ id, kind: "channel-people" });
      root.render(<Dialogs />);
    });
  },
  save: async () => {
    await click(L("ui.dialogs.save"));
  },
};
const inGroup = {
  name: "Leve's sheet of the group",
  open: async (id: string) => {
    await settle(() => {
      root.render(<GroupTalk id={id} />);
    });
    await click(L("ui.leve.team.group.addSomeone"));
  },
  save: async () => {
    await settle(() => {
      document
        .querySelector("form")
        ?.dispatchEvent(new window.Event("submit", { bubbles: true }));
    });
  },
};

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "who reads a channel, from Ana's page to PostgreSQL",
  () => {
    let dir = "";
    let sql: Pool;
    let pool: Pool;
    let chat: PostgresChat;
    let channels: PostgresChannels;
    let serial = 0;

    beforeAll(async () => {
      dir = path.join(mkdtempSync(path.join(tmpdir(), "pg-window-")), "proof");
      mkdirSync(dir);
      await prepareProof(dir);
      const [alpha] = loadProof(dir);
      if (alpha === undefined) {
        throw new Error("An installation is needed");
      }
      sql = new Pool(connection(alpha, "admin"));
      sql.on("error", nothing);
      await sql.query(
        "INSERT INTO people (id, name, role, created_at) SELECT key, value, 'member', 1 FROM jsonb_each_text($1)",
        [NAMES]
      );
      await sql.query(
        "INSERT INTO agents (id, name, handle, created_at, updated_at) VALUES ('agent-lia', 'Agent Lia', 'lia', 1, 1)"
      );
      pool = await startInstallation(alpha);
      chat = new PostgresChat(pool, {
        deliver: (out) => {
          for (const { event, to } of out) {
            if (to === ANA.id) {
              emit(event);
            }
          }
        },
        revocations: revocationsOf(alpha),
      });
      channels = new PostgresChannels(pool, chat);
    }, 300_000);

    beforeEach(() => {
      setLang("en");
      rpc.mockReset();
      const answers: Record<string, (params: unknown) => Promise<unknown>> = {
        setChannelMembers: async (params) => {
          // oxlint-disable-next-line no-unsafe-type-assertion -- as the page sends it
          await channels.setChannelMembers(ANA, params as { id: string });
        },
        setChannelPeople: async (params) =>
          await answerRpc(chat, ANA, "setChannelPeople", params),
        snapshot: async () => ({ ...REST, ...(await chat.snapshot(ANA)) }),
      };
      rpc.mockImplementation(
        async (method, params) => await answers[method]?.(params)
      );
      root = createRoot(at);
    });

    afterEach(async () => {
      await settle(() => {
        store.openDialog(null);
        root.unmount();
      });
    });

    afterAll(async () => {
      setLang("pt");
      await pool?.end();
      await sql?.end();
      if (existsSync(path.join(dir, "proof.json"))) {
        await cleanProof(dir);
      }
      discardRevocations(defaultRevocations(dir));
    }, 120_000);

    // A channel Ana looks after, on her page as it opens. Open to everyone without `people`.
    const room = async (people?: string[]): Promise<string> => {
      serial += 1;
      const id = await channels.createChannel(ANA, {
        name: `room-${serial}`,
        ...(people && { people }),
      });
      await settle(async () => {
        await chat.idle();
        await store.start();
      });
      return id;
    };
    const readers = async (id: string): Promise<string[]> => {
      const { rows } = await sql.query<{ person_id: string }>(
        "SELECT person_id FROM conversation_people WHERE conversation_id = $1 ORDER BY person_id",
        [id]
      );
      return rows.map((r) => r.person_id);
    };
    // What is done while Ana's window is open, until her page hears of it.
    const meanwhile = async (work: () => Promise<unknown>): Promise<void> => {
      await settle(async () => {
        await work();
        await chat.idle();
      });
    };
    const saved = async (place: typeof inWindow): Promise<string[]> => {
      await place.save();
      await meanwhile(async () => {
        await Promise.allSettled(
          rpc.mock.results.map(async (r) => {
            await r.value;
          })
        );
      });
      return rpc.mock.calls.flatMap(([method]) =>
        method.startsWith("setChannel") ? [method] : []
      );
    };

    it.each([inWindow, inGroup])(
      "leaves out whoever left while $name was open",
      async (place) => {
        const id = await room(["bruno", "carla"]);
        await place.open(id);
        await meanwhile(async () => {
          await channels.leaveChannel(BRUNO, { id });
        });
        await click("Davi");
        await expect(saved(place)).resolves.toStrictEqual(["setChannelPeople"]);
        await expect(readers(id)).resolves.toStrictEqual([
          "ana",
          "carla",
          "davi",
        ]);
      }
    );

    it("puts only an agent in a group closed while its sheet was open", async () => {
      const id = await room();
      await inGroup.open(id);
      await meanwhile(async () => {
        await chat.setChannelPeople(ANA, { id, people: ["bruno"] });
      });
      await click("Agent Lia");
      await expect(saved(inGroup)).resolves.toStrictEqual([
        "setChannelMembers",
      ]);
      expect(document.querySelector(".lv-field__bad")).toBeNull();
      await expect(readers(id)).resolves.toStrictEqual(["ana", "bruno"]);
      expect(channel(id)?.members).toStrictEqual(["agent-lia"]);
    });
  }
);
