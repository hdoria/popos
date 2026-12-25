// The app's page while someone signs in (src/main/connect-page.ts), run with
// its own script against a stand-in for its bridge: what it draws of the step
// main says, and what it sends back.
import { parseHTML } from "linkedom";
import { expect, test } from "vitest";

import { connectPage } from "../src/main/connect-page";
import type { DoorView } from "../src/main/door-view";

const EMAIL: DoorView = {
  fields: [{ label: "Email", name: "email", value: "" }],
  go: { do: "email", label: "Send code" },
  host: "popos.example.com",
  links: [{ do: "elsewhere", label: "Use another address" }],
  text: "Type your email",
  title: "Sign in to PopOS",
};

interface Field {
  value: string;
}

const unheard = (): void => {
  throw new Error("the page never asked to hear of changes");
};

async function settled(): Promise<void> {
  await new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

function open(answer: (action: { do?: string }) => DoorView) {
  const page = connectPage({ lang: "en", localKept: false, mac: false });
  const { document, window } = parseHTML(page);
  const sent: unknown[] = [];
  let servers: unknown[] = [];
  let changed = unheard;
  Object.assign(window, {
    tucanoConnect: {
      door: (action: { do?: string }) => {
        if (action.do !== undefined) {
          sent.push(action);
        }
        return answer(action);
      },
      list: () => servers,
      onChanged: (heard: () => void) => {
        changed = heard;
      },
    },
  });
  const script = document.querySelector("script")?.textContent ?? "";
  // oxlint-disable-next-line typescript/no-implied-eval, eslint/no-new-func, typescript/no-unsafe-call -- runs the page's own script, as the browser does
  new Function("window", "document", script)(window, document);
  const at = (id: string) => {
    const found = document.querySelector<HTMLElement & Field>(`#${id}`);
    if (!found) {
      throw new Error(`no #${id} on the page`);
    }
    return found;
  };
  return {
    at,
    document,
    sent,
    show: (next: unknown[]) => {
      servers = next;
      changed();
    },
    submit: async () => {
      const event = { preventDefault: () => true };
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the handler reads nothing else of the event
      await at("door").onsubmit?.(event as unknown as SubmitEvent);
    },
  };
}

test("draws the step main says and sends what was typed", async () => {
  const page = open(() => EMAIL);
  await settled();
  expect(page.at("title").textContent).toBe("Sign in to PopOS");
  expect(page.at("host").textContent).toBe("popos.example.com");
  expect(page.at("err").hidden).toBeTruthy();
  expect(page.at("note").hidden).toBeTruthy();
  page.at("email").value = "ana@example.com";
  await page.submit();
  expect(page.sent).toStrictEqual([{ do: "email", email: "ana@example.com" }]);
});

test("never makes markup of what a server said", async () => {
  const said = "<img src=x onerror=alert(1)>";
  const page = open(() => ({
    error: said,
    fields: [{ hint: said, label: said, name: "email", value: said }],
    go: { do: "email", label: said },
    host: said,
    links: [{ do: "change", label: said }],
    note: said,
    text: said,
    title: said,
  }));
  await settled();
  expect(page.at("err").textContent).toBe(said);
  expect(page.at("note").textContent).toBe(said);
  expect(page.at("email").getAttribute("aria-describedby")).toBe("err");
  expect(page.document.querySelector("img")).toBeNull();
});

test("leaves what is being typed alone when only the servers changed", async () => {
  const page = open(() => EMAIL);
  await settled();
  page.at("email").value = "ana@exa";
  page.show([
    { id: "s1", name: "ana.example.com", open: false, origin: "https://x" },
  ]);
  await settled();
  expect(page.at("email").value).toBe("ana@exa");
});
