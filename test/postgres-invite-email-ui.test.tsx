// An invite, on the page: what the window with its link says of whom it is for
// and of its email (docs/adr/0013), and what the list of invites says became of
// that email. The real store and components over a server of the test's own.
import { parseHTML } from "linkedom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { postgresSnapshot } from "../src/server/postgres-chat";
import type { AccessView, PendingInvite } from "../src/shared/administration";
import { inLang, L } from "../src/shared/lang";
import type { CoreEvent, Method, Params, Result } from "../src/shared/rpc";
import type { TeamView } from "../src/shared/teams";

const noop = (): void => {};
const writeText = vi.fn<(text: string) => Promise<void>>(async () => {});
const { document, window } = parseHTML(
  '<html><body><div id="root"></div></body></html>'
);
Object.assign(document, { oninput: null });
Object.assign(window, {
  innerHeight: 800,
  innerWidth: 1200,
  tucano: { onNavigate() {}, viewing() {} },
});
Object.assign(globalThis, {
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
  Node: window.Node,
  document,
  localStorage: { getItem: () => null, removeItem() {}, setItem() {} },
  location: {
    hostname: "popos.example.com",
    origin: "https://popos.example.com",
    pathname: "/",
  },
  matchMedia: () => ({
    addEventListener() {},
    matches: false,
    removeEventListener() {},
  }),
  window,
});
Object.defineProperty(globalThis.navigator, "clipboard", {
  configurable: true,
  value: { writeText },
});

type Answers = {
  [M in Method]?: () => Result<M> | Promise<Result<M>>;
};
let answers: Answers = {};
const calls: [Method, unknown][] = [];
async function fakeCall<M extends Method>(
  method: M,
  ...[p]: Params<M> extends undefined ? [] : [Params<M>]
): Promise<Result<M>> {
  calls.push([method, p]);
  const answer: Answers[M] = answers[method];
  if (answer === undefined) {
    throw new Error(`Nothing answers ${method}`);
  }
  return await Promise.resolve(answer());
}
let emit: (event: CoreEvent) => void = noop;
vi.mock(import("../src/renderer/src/rpc"), () => ({
  call: fakeCall,
  connect: async (apply: typeof emit) => {
    emit = apply;
    await Promise.resolve();
  },
  disconnect() {},
}));

const { createRoot } = await import("react-dom/client");
const { PeopleRolesPage } =
  await import("../src/renderer/src/components/PeopleRoles");
const { Dialogs } = await import("../src/renderer/src/components/Dialogs");
const { InviteDialogs } =
  await import("../src/renderer/src/components/InviteFlow");
const { setServed } = await import("../src/renderer/src/served");
const store = await import("../src/renderer/src/store");

const METHODS: Method[] = [
  "invitePerson",
  "myEmail",
  "openInvites",
  "peopleAndRoles",
  "renewInvite",
  "revokeInvite",
];
const access: AccessView = {
  id: "me",
  permissions: ["invite_members"],
  role: "owner",
  roles: [],
};
const EMAIL = "lia@example.com";
const pending = (more: Partial<PendingInvite> = {}): PendingInvite => ({
  about: "",
  createdAt: Date.now(),
  createdBy: "me",
  email: EMAIL,
  expired: false,
  expiresAt: Date.now() + 1000,
  id: "one",
  role: "member",
  ...more,
});

let root: Root;
let invites: PendingInvite[] = [];
let mail: PendingInvite["mail"];
const made = (): Result<"invitePerson"> => ({
  code: "secret-code",
  expiresAt: 1,
  id: "one",
  ...(mail === undefined ? {} : { mail }),
});

beforeEach(async () => {
  const mount = document.querySelector("#root");
  if (mount === null) {
    throw new Error("No page");
  }
  root = createRoot(mount);
  invites = [];
  mail = undefined;
  calls.length = 0;
  answers = {
    invitePerson: made,
    openInvites: () => invites,
    peopleAndRoles: () => ({
      access,
      members: [],
      people: [{ id: "me", name: "Ana", role: "owner" }],
      roles: [],
    }),
    renewInvite: made,
    snapshot: () =>
      postgresSnapshot(
        {
          agents: [],
          boardReplies: [],
          conversations: [],
          former: [],
          managesAgents: false,
          messages: [],
          pendingDms: [],
          people: [{ about: "", id: "me", name: "Ana", role: "owner" }],
          you: "me",
        },
        {
          agents: { manage: false, service: "available" },
          installation: "Team",
          methods: METHODS,
          name: "Ana",
          prefs: { language: "en" },
        }
      ),
  };
  await store.start();
});
afterEach(async () => {
  await act(async () => {
    store.openDialog(null);
    root.unmount();
    await Promise.resolve();
  });
  setServed({});
});

async function show(...list: PendingInvite[]): Promise<void> {
  invites = list;
  await act(async () => {
    root.render(
      <>
        <PeopleRolesPage />
        <Dialogs />
        <InviteDialogs />
      </>
    );
    await Promise.resolve();
  });
}
const click = async (label: string): Promise<void> => {
  const button = [...document.querySelectorAll("button")].find(
    (b) => b.textContent.trim() === label
  );
  if (button === undefined) {
    throw new Error(`No button says ${label}`);
  }
  await act(async () => {
    button.dispatchEvent(new window.Event("click", { bubbles: true }));
    await Promise.resolve();
  });
};
const cancel = async (): Promise<void> => {
  await click(L("ui.invite.cancelInvite"));
  await act(async () => {
    document
      .querySelector('[role="dialog"] .btn--danger')
      ?.dispatchEvent(new window.Event("click", { bubbles: true }));
    await Promise.resolve();
  });
};
const type = async (where: string, value: string): Promise<void> => {
  const field = document.querySelector(where);
  expect(field).toBeInstanceOf(window.HTMLInputElement);
  // A browser says "text" of one with no type. This DOM doesn't, and React
  // hears typing only in the types it knows.
  if (field?.hasAttribute("type") === false) {
    field.setAttribute("type", "text");
  }
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      "value"
    )?.set?.call(field, value);
    field?.dispatchEvent(new window.Event("input", { bubbles: true }));
    await Promise.resolve();
  });
};
const typeEmail = async (value: string): Promise<void> => {
  await type('[role="dialog"] input[type="email"]', value);
};
const news = async (...list: PendingInvite[]): Promise<void> => {
  invites = list;
  await act(async () => {
    emit({ type: "invites" });
    await Promise.resolve();
  });
};
const note = (): Element | null =>
  document.querySelector(".invite-ready .note");
const row = (): string =>
  document.querySelector(".people-roles__invite")?.textContent ?? "";
const tags = (): string[] =>
  [...document.querySelectorAll(".people-roles__invite .tag--warn")].map(
    (tag) => tag.textContent
  );

test.each([
  ["waiting", "ui.invite.emailWaiting", "note"],
  ["failed", "ui.invite.emailFailed", "note note--error"],
] as const)(
  "the window with the link says that its email is %s, and to whom",
  async (state, says, look) => {
    mail = state;
    await show();
    await click(L("ui.people.invite"));
    await typeEmail(` ${EMAIL} `);
    await click(L("ui.invite.createInvite"));
    expect(calls).toContainEqual([
      "invitePerson",
      expect.objectContaining({ email: EMAIL }),
    ]);
    expect(note()?.textContent).toBe(L(says, { email: EMAIL }));
    expect(note()?.className).toBe(look);
    // It points at the message by where it is.
    expect(note()?.textContent).not.toMatch(/above/u);
    // The link is there all the same.
    await click(L("ui.invite.copy"));
    expect(writeText).toHaveBeenLastCalledWith(
      expect.stringContaining("secret-code")
    );
  }
);

test("it says nothing of an email on a server that sent none", async () => {
  await show();
  await click(L("ui.people.invite"));
  await typeEmail(EMAIL);
  await click(L("ui.invite.createInvite"));
  expect(document.querySelector(".invite-ready")).not.toBeNull();
  expect(note()).toBeNull();
});

const SALES: TeamView = {
  agents: [],
  channels: [],
  createdAt: 0,
  id: "sales",
  name: "Sales",
  people: [],
  right: "edit",
  updatedAt: 0,
};
const inviteLia = async (): Promise<void> => {
  answers.teams = () => [SALES];
  setServed({
    postgres: { methods: [...METHODS, "setPersonAccess", "teams"] },
  });
  await show();
  await click(L("ui.people.invite"));
  await type('[role="dialog"] .grid2 input', "  Lia   Costa ");
  await act(async () => {
    [...document.querySelectorAll<HTMLElement>('[role="dialog"] label.check')]
      .find((label) => label.textContent === SALES.name)
      ?.querySelector("input")
      ?.click();
    await Promise.resolve();
  });
  await click(L("ui.invite.createInvite"));
  expect(calls).toContainEqual([
    "invitePerson",
    expect.objectContaining({ teams: [SALES.id] }),
  ]);
};
const ready = (): string =>
  document.querySelector(".invite-ready__head")?.textContent.trim() ?? "";
const title = (): string =>
  document.querySelector(".invite-ready .modal__head")?.textContent ?? "";
const summed = (team: string): string =>
  [
    store.roleLabel("member"),
    L("ui.invite.seesWhatYouPicked"),
    L("ui.invite.inTeams", { teams: team }),
  ].join(" · ");
const liaReady = (): string =>
  L("ui.invite.inviteReady", { hasName: true, name: "Lia Costa" });

test.each(["before", "after"])(
  "the window with the link says the team's name of now, when the list comes %s it",
  async (when) => {
    // Another person renamed the team while the form was open.
    const kept = pending({ name: "Lia Costa", teams: ["Revenue"] });
    if (when === "before") {
      answers.invitePerson = async () => {
        await news(kept);
        return made();
      };
    }
    await inviteLia();
    if (when === "after") {
      await news(kept);
    }
    expect(ready()).toBe(summed("Revenue"));
    expect(title()).toBe(liaReady());
  }
);

test("the window with the link has the person's name as the server keeps it", async () => {
  await inviteLia();
  expect(title()).toBe(liaReady());
  await click(L("ui.invite.copy"));
  expect(writeText).toHaveBeenLastCalledWith(
    expect.stringContaining("Lia Costa")
  );
});

test("the link stays, and nothing is said to have failed, when the list can't be read", async () => {
  answers.invitePerson = async () => {
    answers.openInvites = () => {
      throw new Error("No list");
    };
    await news();
    return made();
  };
  await inviteLia();
  expect(calls.filter(([method]) => method === "openInvites")).toHaveLength(2);
  expect(ready()).toBe(summed(SALES.name));
  expect(title()).toBe(liaReady());
  expect(
    document.querySelector(
      '.invite-ready [role="alert"], .invite-ready .note--error'
    )
  ).toBeNull();
  expect(store.getState().toasts).toStrictEqual([]);
  await click(L("ui.invite.copy"));
  expect(writeText).toHaveBeenLastCalledWith(
    expect.stringContaining("secret-code")
  );
});

test("a list with another invite, or one that comes after the window closed, changes nothing", async () => {
  await inviteLia();
  await news(pending({ id: "two", name: "Rui", teams: ["Stock"] }));
  expect(ready()).toBe(summed(SALES.name));
  await click(L("ui.invite.done"));
  await news(pending({ name: "Lia Costa", teams: ["Revenue"] }));
  expect(document.querySelector(".invite-ready")).toBeNull();
});

test("another link for an invite says what the server kept of it too", async () => {
  await show(pending({ name: "Lia", teams: ["Sales"] }));
  answers.renewInvite = () => ({ ...made(), id: "two" });
  await click(L("ui.invite.makeAnotherLink"));
  expect(ready()).toContain(L("ui.invite.inTeams", { teams: "Sales" }));
  await news(pending({ id: "two", name: "Lia", teams: ["Revenue"] }));
  expect(ready()).toContain(L("ui.invite.inTeams", { teams: "Revenue" }));
});

test("the list says what became of each email, and the news of one is read again", async () => {
  await show(pending({ mail: "waiting" }));
  expect(row()).toContain(L("ui.invite.mailWaiting"));
  expect(row()).not.toMatch(/Sent today/u);
  await news(pending({ mail: "sent" }));
  expect(row()).toContain(L("ui.invite.mailSent"));
  expect(tags()).toStrictEqual([]);
});

test("one no one knows was sent stands out, with what to do, and another link sends it again", async () => {
  await show(pending({ mail: "failed" }));
  expect(tags()).toStrictEqual([L("ui.invite.mailFailed")]);
  expect(row()).toContain(L("ui.invite.mailFailedHow"));
  // The link already sent stops working with the next one.
  expect(L("ui.invite.mailFailedHow")).toMatch(/cancels this one/u);
  mail = "waiting";
  await click(L("ui.invite.makeAnotherLink"));
  expect(calls).toContainEqual(["renewInvite", { id: "one" }]);
  expect(note()?.textContent).toBe(
    L("ui.invite.emailWaiting", { email: EMAIL })
  );
});

test("who can't make another link reads that it is not known to be sent, and nothing to do", async () => {
  await show(pending({ canRenew: false, mail: "failed" }));
  expect(tags()).toStrictEqual([L("ui.invite.mailFailed")]);
  expect(row()).toContain(L("ui.invite.mailUnconfirmed"));
  expect(row()).not.toContain(L("ui.invite.mailFailedHow"));
  expect(row()).not.toMatch(/link/iu);
});

// The mail server may have taken it, and only its answer was lost. What a
// language lacks is said in English, so each is read for every claim.
const CLAIMS =
  /wasn't sent|not sent|can(?:'t|not) be sent|couldn't be sent|não (?:foi|puder ser) enviado|não saiu|gönderilmedi|gönderilemedi|gönderemedik/iu;

test.each([
  [
    "en",
    "Not confirmed as sent",
    "We couldn't confirm that the email was sent",
  ],
  ["pt", "Envio não confirmado", "Não conseguimos confirmar o envio do e-mail"],
  ["tr", "Gönderim doğrulanmadı", "E-postanın gönderildiğini doğrulayamadık"],
] as const)(
  "the list never says in %s that the email didn't go",
  (lang, mark, words) => {
    const says = inLang(lang, () => ({
      how: L("ui.invite.mailFailedHow"),
      mark: L("ui.invite.mailFailed"),
      promise: L("ui.invite.emailWaiting", { email: EMAIL }),
      what: L("ui.invite.mailUnconfirmed"),
    }));
    expect(says.mark).toBe(mark);
    expect(says.what).toBe(words);
    expect(says.how.startsWith(`${words}. `)).toBeTruthy();
    expect(Object.values(says).join(" ")).not.toMatch(CLAIMS);
  }
);

test("a screen reader hears of it what the row shows", async () => {
  await show(pending({ mail: "failed" }));
  expect(row()).toContain(L("ui.invite.mailFailed"));
  const heardOtherwise = document.querySelectorAll(
    ".people-roles__invite [aria-hidden], .people-roles__invite [aria-label]"
  );
  expect(heardOtherwise).toHaveLength(0);
});

test("an expired one says only that, and one never emailed reads as before", async () => {
  await show(pending({ expired: true, mail: "failed" }));
  expect(tags()).toStrictEqual([L("ui.peopleRoles.expired")]);
  expect(row()).not.toContain(L("ui.invite.mailFailedHow"));
  await news(pending());
  expect(row()).toMatch(/Sent today/u);
  expect(tags()).toStrictEqual([]);
});

test("cancelling one that is no longer open says so, and the one that took its place can be cancelled", async () => {
  await show(pending());
  // Another person made a new link for it: the server refuses the old id.
  const gone = L("server.postgresPeople.thatNoLongerExists");
  answers.revokeInvite = () => {
    throw new Error(gone);
  };
  await cancel();
  expect(calls).toContainEqual(["revokeInvite", { id: "one" }]);
  expect(store.getState().toasts.map((toast) => toast.text)).toContain(gone);
  expect(document.querySelector(".people-roles__invite :disabled")).toBeNull();
  await news(pending({ id: "two" }));
  answers.revokeInvite = noop;
  await cancel();
  expect(calls).toContainEqual(["revokeInvite", { id: "two" }]);
});
