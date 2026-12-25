// The sheets of the Leve and the keyboard: opening one takes the focus into it,
// Tab stays in the one on top, and closing it gives the focus back to what
// opened it. Without this, Enter still acts on the page behind.
import { parseHTML } from "linkedom";
import { act, useState } from "react";
import type { ReactNode } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { State } from "../src/renderer/src/store";
import { L, setLang } from "../src/shared/lang";
import type { Method, Params, Result } from "../src/shared/rpc";
import type { Connector, Device, Person } from "../src/shared/types";

const { document, window } = parseHTML(
  '<!doctype html><html><body><div id="root"></div></body></html>'
);
Object.assign(globalThis, {
  document,
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
  matchMedia: () => ({
    addEventListener: vi.fn<() => void>(),
    matches: false,
    removeEventListener: vi.fn<() => void>(),
  }),
  Node: window.Node,
  window,
});
Object.assign(document, { oninput: null });

// linkedom keeps no focus: what has it here, as in a browser. What is gone or
// disabled has none, and only a control or what has a `tabindex` takes it.
const TAKES = "a[href], button, input, select, textarea, [tabindex]";
let focused: Element | undefined;
const focusOn = (el: Element): void => {
  if (el.matches(TAKES) && !el.hasAttribute("disabled")) {
    focused = el;
  }
};
Object.assign(window.HTMLElement.prototype, {
  focus(this: HTMLElement) {
    focusOn(this);
  },
});
const active = (): Element =>
  focused?.isConnected === true && !focused.hasAttribute("disabled")
    ? focused
    : document.body;
Object.defineProperty(document, "activeElement", { get: active });

const PEOPLE: Person[] = [
  { about: "", id: "ana", name: "Ana", role: "owner" },
  { about: "", id: "bia", name: "Bia", role: "member" },
];
let connectors: Connector[];
vi.mock(import("../src/renderer/src/store"), async (original) => {
  const real = await original<typeof import("../src/renderer/src/store")>();
  const state = (): State => ({
    ...real.getState(),
    connectors,
    people: PEOPLE,
    ready: true,
    you: "ana",
  });
  return {
    ...real,
    getState: state,
    useStore: <T,>(select: (s: State) => T): T => select(state()),
  };
});

const google = (mine?: Connector["mine"]): Connector => ({
  auth: "oauth",
  id: "g1",
  kind: "remote",
  name: "Composio",
  people: [],
  scope: "person",
  status: "disconnected",
  tools: [],
  url: "https://connect.composio.dev/mcp",
  ...(mine ? { mine } : {}),
});
const PHONE: Device = { createdAt: 1, id: "phone", label: "Telefone antigo" };
const LOGIN = {
  agents: [],
  createdAt: 1,
  id: "l1",
  origin: "https://conta.example",
  updatedAt: 1,
  username: "ana",
};
type Answers = { [M in Method]?: () => Result<M> | Promise<Result<M>> };
const answers: Answers = {
  addConnector: async () => "g1",
  connectMyAccount: async () => ({}),
  linkApps: async () => [],
  myDevices: () => [PHONE],
  vaultLogins: () => [LOGIN],
};
async function fakeCall<M extends Method>(
  method: M,
  ..._params: Params<M> extends undefined ? [] : [Params<M>]
): Promise<Result<M>> {
  const answer: Answers[M] = answers[method];
  if (answer === undefined) {
    throw new Error(`nothing answers ${method}`);
  }
  return await Promise.resolve(answer());
}
vi.mock(import("../src/renderer/src/rpc"), async (original) => ({
  ...(await original()),
  call: fakeCall,
}));

const { createRoot } = await import("react-dom/client");
const { LeveSettings } =
  await import("../src/renderer/src/components/leve/LeveSettings");
const { LeveLogins } =
  await import("../src/renderer/src/components/leve/Logins");
const { ServicesPage } =
  await import("../src/renderer/src/components/leve/Accounts");
const { Sheet } = await import("../src/renderer/src/components/leve/team/bits");
const { Modal } = await import("../src/renderer/src/components/Modal");
const { openDialog } = await import("../src/renderer/src/store");

let root: Root;
const doing = async (work: () => void): Promise<void> => {
  await act(async () => {
    work();
    await Promise.resolve();
  });
};
const show = async (node: ReactNode): Promise<void> => {
  await doing(() => {
    root.render(node);
  });
};
const dialogs = (): Element[] => [
  ...document.querySelectorAll('[role="dialog"]'),
];
// The one on top.
const dialog = (): Element => dialogs().at(-1)!;
const title = (): Element => dialog().querySelector("h2")!;
const button = (label: string, within: ParentNode = document): Element =>
  [...within.querySelectorAll("button")].find(
    (b) =>
      b.textContent.trim() === label || b.getAttribute("aria-label") === label
  )!;
const line = (words: string): Element =>
  [...document.querySelectorAll("button.lv-set__row")].find((b) =>
    b.textContent.includes(words)
  )!;
// Pressed from the keyboard: what is pressed has the focus.
const press = async (el: Element): Promise<void> => {
  focusOn(el);
  await doing(() => {
    el.dispatchEvent(new window.Event("click", { bubbles: true }));
  });
};
const submit = async (): Promise<void> => {
  await doing(() => {
    dialog().dispatchEvent(
      new window.Event("submit", { bubbles: true, cancelable: true })
    );
  });
};
const key = async (
  name: string,
  held: { repeat?: boolean; shiftKey?: boolean } = {}
): Promise<Event> => {
  const event = Object.assign(
    new window.Event("keydown", { cancelable: true }),
    { key: name, ...held }
  );
  await doing(() => {
    window.dispatchEvent(event);
  });
  return event;
};
const isStop = (el: Element): boolean =>
  el.matches(TAKES) &&
  !el.hasAttribute("disabled") &&
  el.getAttribute("tabindex") !== "-1";
// Tab, and where a browser goes when the page doesn't say otherwise: the next
// stop of the whole page, whatever covers it.
const tab = async (shiftKey = false): Promise<Element> => {
  const event = await key("Tab", { shiftKey });
  if (!event.defaultPrevented) {
    const here = active();
    const all = [...document.querySelectorAll("*")].filter(
      (el) => el === here || isStop(el)
    );
    focused = all[all.indexOf(here) + (shiftKey ? -1 : 1)];
  }
  return active();
};

beforeEach(() => {
  setLang("pt");
  focused = undefined;
  connectors = [];
  root = createRoot(document.querySelector("#root")!);
});
afterEach(async () => {
  await doing(() => {
    root.unmount();
  });
});

interface Opens {
  // What opens it.
  by: () => Element;
  // What has the focus once it is open.
  first: () => Element;
  // The button that closes it.
  leaves: Parameters<typeof L>[0];
  mine?: Connector;
  page: ReactNode;
  sheet: string;
}
const SHEETS: Opens[] = [
  {
    by: () => line(L("ui.leve.leveSettings.yourDevices")),
    first: title,
    leaves: "ui.leve.team.sharedDevices.done",
    page: <LeveSettings />,
    sheet: "your devices, on the title",
  },
  {
    by: () => button(L("ui.leve.leveSettings.showEverythingCompleteMode")),
    first: () => button(L("ui.leve.leveSettings.notNow"), dialog()),
    leaves: "ui.leve.leveSettings.notNow",
    page: <LeveSettings />,
    sheet: "showing everything, on the button that asks for it",
  },
  {
    by: () => line("conta.example"),
    first: title,
    leaves: "ui.leve.logins.cancel",
    page: <LeveLogins />,
    sheet: "a login being changed, on the title",
  },
  {
    by: () => button(L("ui.leve.logins.keepALogin")),
    first: () => dialog().querySelector("input")!,
    leaves: "ui.leve.logins.cancel",
    page: <LeveLogins />,
    sheet: "a new login, on the field that asks for it",
  },
  {
    by: () => button(L("ui.leve.services.connect")),
    first: () => button(L("ui.leve.services.notNow"), dialog()),
    leaves: "ui.leve.services.notNow",
    page: <ServicesPage />,
    sheet: "a service being linked, on the button that asks for it",
  },
  {
    by: () => button(L("ui.leve.services.connect")),
    first: title,
    leaves: "ui.leve.services.notNow",
    mine: google(),
    page: <ServicesPage mine />,
    sheet: "one's own account, on the title",
  },
  {
    by: () => button(L("ui.leve.services.connected")),
    first: title,
    leaves: "ui.leve.services.done",
    mine: google({ status: "connected" }),
    page: <ServicesPage mine />,
    sheet: "the Google apps, on the title",
  },
];

describe.each(SHEETS)("$sheet", ({ by, first, leaves, mine, page }) => {
  let opener: Element;
  beforeEach(async () => {
    connectors = mine ? [mine] : [];
    await show(page);
    opener = by();
    await press(opener);
  });

  it("has the focus once it is open", () => {
    expect(dialogs()).toHaveLength(1);
    expect(active()).toBe(first());
  });

  it.each([
    { keys: "Tab", shift: false },
    { keys: "Shift+Tab", shift: true },
  ])("keeps $keys, which goes through all of it", async ({ shift }) => {
    const stops = [...dialog().querySelectorAll("*")].filter(isStop);
    const seen = new Set<Element>();
    for (let n = 0; n < stops.length * 2; n += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one key after the other
      const at = await tab(shift);
      expect(dialog().contains(at)).toBeTruthy();
      seen.add(at);
    }
    expect(seen).toStrictEqual(new Set(stops));
  });

  it("gives the focus back once its button closes it", async () => {
    await press(button(L(leaves), dialog()));
    expect(dialogs()).toHaveLength(0);
    expect(active()).toBe(opener);
  });

  it("gives the focus back once a click beside it closes it", async () => {
    // The mouse on what takes no focus: nothing has it when the click comes.
    focused = undefined;
    await press(document.querySelector(".lv-sheet")!);
    expect(dialogs()).toHaveLength(0);
    expect(active()).toBe(opener);
  });
});

describe("a sheet that turns into another", () => {
  it.each([
    {
      mine: [],
      page: <ServicesPage />,
      start: async () => {
        await press(button("Ligar o Google", dialog()));
      },
      which: "a service being linked",
    },
    {
      mine: [google()],
      page: <ServicesPage mine />,
      start: submit,
      which: "one's own account",
    },
  ])(
    "takes the focus along, and gives it back to what opened the first: $which",
    async ({ mine, page, start }) => {
      connectors = mine;
      await show(page);
      const opener = button(L("ui.leve.services.connect"));
      await press(opener);
      const before = dialog();
      await start();
      expect(before.isConnected).toBeFalsy();
      expect(dialog().getAttribute("aria-labelledby")).toBe("lv-apps");
      expect(active()).toBe(title());
      await press(button(L("ui.leve.services.done"), dialog()));
      expect(dialogs()).toHaveLength(0);
      expect(active()).toBe(opener);
    }
  );
});

const stay = (): void => {
  /* Nothing closes it. */
};
const field = (name: string): Element =>
  document.querySelector(`[name="${name}"]`)!;

function Typing(): ReactNode {
  const [text, setText] = useState("");
  return (
    <Sheet
      title="Pasta"
      onClose={() => {
        setText("");
      }}
    >
      <input name="one" autoFocus />
      <input name="two" readOnly value={text} />
      <button
        type="button"
        onClick={() => {
          setText(`${text}a`);
        }}
      >
        letra
      </button>
    </Sheet>
  );
}

// `once`: what opens the second sheet goes away as it does.
function Stacked({ once = false }: { once?: boolean }): ReactNode {
  const [on, setOn] = useState(false);
  const [used, setUsed] = useState(false);
  const close = (): void => {
    setOn(false);
  };
  return (
    <>
      <Sheet id="under" title="Pasta" onClose={stay}>
        {!(once && used) && (
          <button
            type="button"
            onClick={() => {
              setOn(true);
              setUsed(true);
            }}
          >
            nova
          </button>
        )}
        <button type="button">pronto</button>
      </Sheet>
      {on && (
        <Sheet id="over" title="Nova pasta" onClose={close}>
          <button type="button">um</button>
          <button type="button" onClick={close}>
            fechar
          </button>
        </Sheet>
      )}
    </>
  );
}

// A page with what opens a sheet, and what comes after it.
function Page({ children }: { children: ReactNode }): ReactNode {
  return (
    <>
      <button type="button">abre</button>
      {children}
    </>
  );
}

// A sheet, one for each folder, under a question of the whole app.
function Asking({
  answered = false,
  folder,
}: {
  answered?: boolean;
  folder: string;
}): ReactNode {
  return (
    <>
      <Sheet key={folder} title={folder} onClose={stay}>
        <button type="button">um</button>
      </Sheet>
      {!answered && (
        <Modal title="Tem certeza?" onClose={stay}>
          <button type="button">sim</button>
        </Modal>
      )}
    </>
  );
}

describe("the focus in a sheet", () => {
  it("goes back once Esc closes it", async () => {
    await show(<LeveSettings />);
    const opener = line(L("ui.leve.leveSettings.yourDevices"));
    await press(opener);
    await key("Escape");
    expect(dialogs()).toHaveLength(0);
    expect(active()).toBe(opener);
  });

  it("stays in the field while the person types", async () => {
    await show(<Typing />);
    expect(active()).toBe(field("one"));
    focusOn(field("two"));
    // Each letter draws the page again, with another `onClose`.
    await doing(() => {
      button("letra").dispatchEvent(
        new window.Event("click", { bubbles: true })
      );
    });
    expect(field("two").getAttribute("value")).toBe("a");
    expect(active()).toBe(field("two"));
  });

  it("comes back to the sheet when what had it is gone", async () => {
    await show(
      <Sheet title="Pasta" onClose={stay}>
        <button type="button">um</button>
        <button type="button">dois</button>
      </Sheet>
    );
    focused = undefined;
    await expect(tab()).resolves.toBe(button("um"));
    focused = undefined;
    await expect(tab(true)).resolves.toBe(button("dois"));
  });

  it("goes on from a row, which Tab itself never stops at", async () => {
    await show(
      <Sheet title="Pasta" onClose={stay}>
        <button type="button">um</button>
        <div id="between" tabIndex={-1} />
        <button type="button">dois</button>
        <div id="after" tabIndex={-1} />
      </Sheet>
    );
    const between = document.querySelector("#between")!;
    focusOn(between);
    await expect(tab()).resolves.toBe(button("dois"));
    focusOn(between);
    await expect(tab(true)).resolves.toBe(button("um"));
    focusOn(document.querySelector("#after")!);
    await expect(tab()).resolves.toBe(button("um"));
    focusOn(title());
    await expect(tab(true)).resolves.toBe(button("dois"));
  });

  it("is held by the sheet on top, then by the one under it", async () => {
    await show(<Stacked />);
    const opener = button("nova");
    await press(opener);
    expect(active()).toBe(title());
    await expect(tab()).resolves.toBe(button("um"));
    await expect(tab()).resolves.toBe(button("fechar"));
    await expect(tab()).resolves.toBe(button("um"));
    await press(button("fechar"));
    expect(active()).toBe(opener);
    await expect(tab()).resolves.toBe(button("pronto"));
    await expect(tab()).resolves.toBe(opener);
  });

  it("never goes behind the sheet under the one that closed", async () => {
    await show(<Page>{null}</Page>);
    focusOn(button("abre"));
    await show(
      <Page>
        <Stacked once />
      </Page>
    );
    await press(button("nova"));
    await press(button("fechar"));
    expect(active()).toBe(document.body);
    await expect(tab()).resolves.toBe(button("pronto"));
  });

  it("is left where a field of the sheet put it with Tab", async () => {
    await show(
      <Sheet title="Pasta" onClose={stay}>
        <button type="button">um</button>
        <button type="button">dois</button>
      </Sheet>
    );
    focusOn(button("dois"));
    const taken = Object.assign(
      new window.Event("keydown", { cancelable: true }),
      { key: "Tab" }
    );
    taken.preventDefault();
    await doing(() => {
      window.dispatchEvent(taken);
    });
    expect(active()).toBe(button("dois"));
  });

  it("is left to a window of the whole app over the sheet", async () => {
    await show(<Asking folder="Pasta" />);
    const close = dialog().querySelector("button")!;
    focusOn(close);
    await expect(tab()).resolves.toBe(button("sim"));
    await expect(tab()).resolves.toBe(close);
    // Nor does another sheet that opens under it take the focus.
    focusOn(button("sim"));
    await show(<Asking folder="Outra pasta" />);
    expect(active()).toBe(button("sim"));
  });

  it("goes into a sheet that opened under such a window, once it goes", async () => {
    openDialog({ id: "g1", kind: "oauth", url: "https://login.example" });
    await show(<Asking folder="Ligar o Google" />);
    focusOn(button("sim"));
    await show(<Asking folder="Aplicativos do Google" />);
    expect(active()).toBe(button("sim"));
    openDialog(null);
    await show(<Asking answered folder="Aplicativos do Google" />);
    expect(dialogs()).toHaveLength(1);
    expect(active()).toBe(title());
  });

  it("doesn't press a button with an Enter still held down", async () => {
    await show(
      <Sheet title="Pasta" onClose={stay}>
        <button type="button">um</button>
        <textarea name="text" />
      </Sheet>
    );
    focusOn(button("um"));
    const first = await key("Enter");
    const again = await key("Enter", { repeat: true });
    focusOn(field("text"));
    const written = await key("Enter", { repeat: true });
    expect(
      [first, again, written].map((event) => event.defaultPrevented)
    ).toStrictEqual([false, true, false]);
  });

  it("reaches whoever is calling, who is over the sheet", async () => {
    await show(
      <>
        <div className="call-rings">
          <button type="button">atender</button>
          <button type="button">recusar</button>
        </div>
        <button type="button">atrás</button>
        <Sheet title="Pasta" onClose={stay}>
          <button type="button">um</button>
        </Sheet>
      </>
    );
    await expect(tab()).resolves.toBe(button("um"));
    await expect(tab()).resolves.toBe(button("atender"));
    await expect(tab()).resolves.toBe(button("recusar"));
    await expect(tab()).resolves.toBe(button("um"));
    await expect(tab(true)).resolves.toBe(button("recusar"));
  });

  it("stays where the page sent it as the sheet closed", async () => {
    await show(<Page>{null}</Page>);
    focusOn(button("abre"));
    await show(
      <Page>
        <Sheet title="Pasta" onClose={stay}>
          <button type="button">um</button>
        </Sheet>
      </Page>
    );
    expect(active()).toBe(title());
    await show(
      <Page>
        <input name="next" autoFocus />
      </Page>
    );
    expect(active()).toBe(field("next"));
  });
});
