// Agents answering through subscriptions (docs/adr/0012) in the app's real
// page, on the built server (out/) and PostgreSQL, in Chromium. The server runs
// in its image's own base with the user and the limits of deploy/compose.yaml,
// so what it starts is held by the kernel as in production. Two Claude accounts,
// a ChatGPT one and a Grok one are connected with no terminal, one agent reads a
// service and asks before it writes, and a plan's limit, a lost sign-in and a
// removal are said on screen. The programs are stand-ins
// (test/helpers/programs-in-place.ts) and so is the service. Needs `npm run build`, Chromium (Playwright) and Docker: runs only
// with POSTGRES_PROOF=1.

/* oxlint-disable no-await-in-loop -- one page, one step after the other */
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

import { Pool } from "pg";
import { chromium } from "playwright";
import type { Browser, Locator, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { isRecord } from "../src/core/ai/service";
import { fakeClaude, GOOD, PAGE, signedInTo } from "./helpers/fake-claude";
import type {
  FakeAnswer,
  FakeCall,
  FakeClaude,
  FakeStanding,
} from "./helpers/fake-claude";
import {
  DEVICE_PAGE,
  fakeCodex,
  Person,
  USER_CODE,
} from "./helpers/fake-codex";
import type { FakeCodex, FakeSettings } from "./helpers/fake-codex";
import { fakeGrok, GROK_CODE, GROK_PAGE } from "./helpers/fake-grok";
import type { FakeGrok } from "./helpers/fake-grok";
import { fakeRemote, text } from "./helpers/fake-remote-mcp";
import type { FakeRemote } from "./helpers/fake-remote-mcp";
import { skipFirstSetup } from "./helpers/first-setup";
import { makeAgent } from "./helpers/make-agent";
import {
  cleanProof,
  connection,
  ensureRoot,
  ensureServer,
  freePort,
  proofInstallation,
} from "./helpers/postgres-proof";
import type { ProofInstallation } from "./helpers/postgres-proof";

declare global {
  interface Window {
    // The test's own ear in the page.
    heard: (text: string) => Promise<void>;
  }
}

const REPO = path.join(import.meta.dirname, "..");
const ready =
  process.env.POSTGRES_PROOF === "1" &&
  (process.env.GITHUB_ACTIONS === "true" ||
    (existsSync(path.join(REPO, "out", "main", "server.js")) &&
      existsSync(chromium.executablePath())));
const FIELD = ".composer__field textarea";
// Where the pictures of the screens go, when asked; nothing is written
// otherwise.
const SHOTS = process.env.AI_ACCOUNTS_UI_SHOTS ?? "";
// Fixtures: no service and no provider ever gave them.
const TOKEN = "fixture-service-token-HH88";
const FIRST = `${GOOD}first-II99`;
const SECOND = `${GOOD}second-JJ10`;
const REFUSED = "refused-code-KK11";
const CHATGPT = "chatgpt-sign-in-LL12";
const GROK = "grok-sign-in-NN14";
const SECRETS = [TOKEN, FIRST, SECOND, REFUSED, CHATGPT, GROK];
const TOOLS = [
  {
    annotations: { readOnlyHint: true },
    description: "Procura tarefas por texto, responsável ou estado.",
    name: "search_issues",
  },
  {
    description: "Cria uma tarefa num projeto.",
    inputSchema: {
      properties: { titulo: { type: "string" } },
      required: ["titulo"],
      type: "object",
    },
    name: "create_issue",
  },
];

// The base the server's image runs on: its last stage.
const base = (): string =>
  readFileSync(path.join(REPO, "Dockerfile"), "utf-8")
    .match(/(?<=^FROM )\S+/gmu)
    ?.at(-1) ?? "";

const docker = (...args: string[]): string =>
  execFileSync("docker", args, { encoding: "utf-8", timeout: 120_000 });

const using = (name: string, args: object): FakeAnswer => ({
  calls: [{ arguments: { service: "Linear", ...args }, name }],
});

// Node runs no module named as the published programs are: a shell hands it
// over, and starts no process for it, since a held one can't.
const asPublished = (bin: string): void => {
  writeFileSync(
    bin,
    `#!/bin/sh
exec /usr/local/bin/node --input-type=module -e '${readFileSync(bin, "utf-8")
      .replace(/^#!.*\n/u, "")
      .replaceAll("'", String.raw`'\''`)}' program "$@"
`
  );
};

const linesOf = (call: FakeCall): Record<string, unknown>[] =>
  call.input
    .map((i): unknown =>
      i.text?.startsWith("{") === true ? JSON.parse(i.text) : undefined
    )
    .filter(isRecord);

const shot = async (page: Page, name: string): Promise<void> => {
  if (SHOTS !== "") {
    await page.screenshot({
      animations: "disabled",
      path: path.join(SHOTS, `${name}.png`),
    });
  }
};
const fits = async (page: Page): Promise<boolean> =>
  await page.evaluate(
    () =>
      document.documentElement.scrollWidth <= window.innerWidth + 1 &&
      ![
        ...document.querySelectorAll(
          "[data-account], [data-account] *, [role=dialog], [role=dialog] *"
        ),
      ].some(
        (e) =>
          !e.classList.contains("sr-only") &&
          e.getBoundingClientRect().right > window.innerWidth + 1
      )
  );
const both = async (
  page: Page,
  name: string,
  show?: Locator
): Promise<void> => {
  for (const width of [390, 1280]) {
    await page.setViewportSize({ height: 860, width });
    await show?.evaluate((e) => {
      e.scrollIntoView({ block: "center" });
    });
    await expect(fits(page)).resolves.toBeTruthy();
    await shot(page, `${name}-${width}`);
  }
};
const openPeople = async (page: Page): Promise<void> => {
  await page.getByRole("button", { name: "Pessoas e papéis" }).click();
  await page.getByRole("heading", { name: "Seu acesso" }).waitFor();
};
const openDmOn = async (page: Page, name: string): Promise<void> => {
  await page
    .locator(".agent-row", { hasText: name })
    .locator(".nav-item")
    .first()
    .click();
  await page.waitForFunction(() => location.hash.startsWith("#/c/"));
};
const sayOn = async (page: Page, words: string): Promise<void> => {
  const field = page.locator(FIELD).first();
  await field.fill(words);
  await field.press("Enter");
};
const focused = async (on: Locator): Promise<boolean> =>
  await on.evaluate((e) => e === document.activeElement);
const account = (page: Page, name: string): Locator =>
  page.locator(`[data-account="${name}"]`);
const cardOf = (page: Page, title: string): Locator =>
  page
    .locator(".card")
    .filter({ has: page.getByRole("heading", { exact: true, name: title }) });

const held = (): {
  promise: Promise<FakeAnswer>;
  resolve: (part: FakeAnswer) => void;
} => {
  const resolves: ((part: FakeAnswer) => void)[] = [];
  // oxlint-disable-next-line promise/avoid-new -- the test says when it is written
  const promise = new Promise<FakeAnswer>((resolve) => {
    resolves.push(resolve);
  });
  return { promise, resolve: (part) => resolves[0]?.(part) };
};

describe.skipIf(!ready)("subscriptions in the browser on PostgreSQL", () => {
  const container = `popos-ai-accounts-${randomBytes(6).toString("hex")}`;
  let root = "";
  let files = "";
  let db: ProofInstallation;
  let admin: Pool;
  let browser: Browser;
  let service: FakeRemote;
  let claude: FakeClaude;
  let codex: FakeCodex;
  let grok: FakeGrok;
  // Whoever is at ChatGPT's page, or Grok's, for one sign-in.
  let ana = new Person();
  // What the workspace of whoever signs in there sets.
  let workspace: FakeSettings = {};
  // What Claude Code says of any account, or of its folder's when unset.
  let standing: FakeStanding | undefined;
  let port = 0;
  // What the next calls of an account end in, when not an answer.
  const failing = new Map<string, FakeAnswer>();
  // Everything the server sent to any page.
  let sent = "";
  const errors: string[] = [];
  const url = (): string => `http://127.0.0.1:${port}`;

  const logs = (): string => {
    const { stderr, stdout } = spawnSync("docker", ["logs", container], {
      encoding: "utf-8",
    });
    return stdout + stderr;
  };

  // What the model says, from what it was asked and what came back so far.
  // Answers written a part at a time, each when the test gives it.
  const parts: Promise<FakeAnswer>[] = [];
  const writes = (): ((part: FakeAnswer) => void) => {
    const { promise, resolve } = held();
    parts.push(promise);
    return resolve;
  };
  const brain = (call: FakeCall): FakeAnswer | Promise<FakeAnswer> => {
    const part = parts.shift();
    if (part !== undefined) {
      return part;
    }
    const failure = failing.get(call.account);
    if (failure !== undefined) {
      return failure;
    }
    const lines = linesOf(call);
    const results = lines.filter((l) => "result" in l);
    const asked = String(lines.findLast((l) => l.role === "user")?.text);
    if (call.tools.length === 0 || !/Linear|tarefa/u.test(asked)) {
      return { text: `Respondo por ${call.account.slice(GOOD.length, -5)}.` };
    }
    if (results.length === 0) {
      return using("service_tools", { query: "" });
    }
    if (asked.includes("Crie")) {
      return using("service_propose", {
        arguments: JSON.stringify({ titulo: "Revisar o contrato de exemplo" }),
        tool: "create_issue",
      });
    }
    if (results.length === 1) {
      return using("service_read", {
        arguments: JSON.stringify({ texto: "contrato" }),
        tool: "search_issues",
      });
    }
    const last: unknown = JSON.parse(String(results.at(-1)?.result));
    return {
      text: `Encontrei: ${isRecord(last) ? String(last.said) : ""}`,
      usage: {
        five_hour: { resetsAt: Date.now() / 1000 + 7200, utilization: 0.42 },
      },
    };
  };

  const start = async (): Promise<void> => {
    const c = connection(db, "admin");
    const env = {
      FAKE_CLAUDE: "/proof/claude.mjs",
      FAKE_CODEX: "/proof/codex.mjs",
      FAKE_GROK: "/proof/grok.mjs",
      TUCANO_CONNECTOR_INTERNAL_ORIGINS: service.origin,
      TUCANO_DATA: "/state",
      TUCANO_DATABASE_URL: `postgres://${c.user}:${db.secrets.adminPassword}@${c.host}:${String(c.port)}/${c.database}`,
      TUCANO_HOST: "127.0.0.1",
      TUCANO_INSTALLATION_ID: db.identity.id,
      TUCANO_LOCALE: "pt",
      TUCANO_PORT: String(port),
      TUCANO_REVOCATIONS: "/revocations",
    };
    execFileSync(
      "docker",
      [
        ..."run --detach --init --read-only --cap-drop ALL".split(" "),
        ..."--security-opt no-new-privileges:true --network host".split(" "),
        ..."--user 10001:10001 --cpus 1 --memory 1g --pids-limit 256".split(
          " "
        ),
        ..."--tmpfs /tmp:size=128m,mode=1777".split(" "),
        ..."--tmpfs /state:uid=10001,gid=10001,mode=0700,exec".split(" "),
        ..."--tmpfs /revocations:uid=10001,gid=10001,mode=0700".split(" "),
        "--name",
        container,
        "--volume",
        `${files}:/proof:ro`,
        ...Object.keys(env).flatMap((name) => ["--env", name]),
        base(),
        "sh",
        "-c",
        `cd /proof/app && node out/main/server.js owner "Ana Ficticia" && exec node --import /proof/programs-in-place.ts out/main/server.js`,
      ],
      { env: { ...process.env, ...env }, timeout: 300_000 }
    );
    await expect
      .poll(
        () => {
          const said = logs();
          const state = docker(
            ..."inspect --format {{.State.Running}}".split(" "),
            container
          );
          if (state.trim() !== "true") {
            throw new Error(`The server did not start:\n${said}`);
          }
          return said;
        },
        { interval: 500, timeout: 90_000 }
      )
      .toContain("Tucano server: http");
  };

  const open = async (width: number): Promise<Page> => {
    const context = await browser.newContext({
      locale: "pt-BR",
      serviceWorkers: "block",
      viewport: { height: 860, width },
    });
    await context.route("**/*", async (route) => {
      const ours = new URL(route.request().url()).origin === url();
      await (ours ? route.continue() : route.abort());
    });
    const page = await context.newPage();
    page.setDefaultTimeout(20_000);
    page.on("pageerror", (e) => errors.push(e.message));
    // Every answer and event come down one stream: all of it is kept.
    await page.exposeFunction("heard", (heard: string) => {
      sent += heard;
    });
    await page.addInitScript(() => {
      const Stream = window.EventSource;
      window.EventSource = class extends Stream {
        constructor(address: string | URL) {
          super(address);
          this.addEventListener("message", (e: MessageEvent<string>) => {
            window.heard(e.data).catch(() => {});
          });
        }
      };
    });
    return page;
  };

  const calls = (): number => claude.calls.length;
  const folders = (): string[] =>
    docker("exec", container, "ls", "/state/ai-accounts")
      .trim()
      .split("\n")
      .filter(Boolean)
      .toSorted();

  // Signs a page in as the owner, or as the person named.
  const its = (...args: string[]): string =>
    docker("exec", container, ...args).trim();

  const pair = async (page: Page, name?: string): Promise<void> => {
    const said = docker(
      "exec",
      container,
      "node",
      "/proof/app/out/main/server.js",
      "pair",
      ...(name === undefined ? [] : ["60", name])
    );
    const code = /\?code=(?<code>[\w-]+)/u.exec(said)?.groups?.code ?? "";
    await page.goto(`${url()}/?code=${code}`);
    await Promise.all([
      page.waitForURL(`${url()}/`),
      page.locator('form[action="./pair"] button').click(),
    ]);
  };
  const enter = async (page: Page, name?: string): Promise<void> => {
    await pair(page, name);
    await page.locator(FIELD).waitFor();
  };

  beforeAll(async () => {
    service = await fakeRemote({ auth: { token: TOKEN }, tools: TOOLS });
    root = path.join(mkdtempSync(path.join(tmpdir(), "pg-plans-ui-")), "proof");
    mkdirSync(root);
    const ground = ensureRoot(root);
    db = proofInstallation(
      ground.path,
      ground.id,
      "empty",
      { id: randomUUID(), port: await freePort() },
      {
        adminPassword: randomBytes(24).toString("hex"),
        appPassword: "",
        serverKey: randomBytes(32).toString("base64"),
      }
    );
    await ensureServer(db);
    admin = new Pool(connection(db, "admin"));
    admin.on("error", () => {});
    // What the image carries, and the stand-ins. In the home folder: a Mac's
    // Docker shares that one, not always the temporary one.
    files = mkdtempSync(path.join(homedir(), ".popos-plans-ui-"));
    for (const part of [
      "out/main",
      "out/renderer",
      "db/migrations",
      "config",
      "package.json",
    ]) {
      cpSync(path.join(REPO, part), path.join(files, "app", part), {
        recursive: true,
      });
    }
    cpSync(
      path.join(import.meta.dirname, "helpers", "programs-in-place.ts"),
      path.join(files, "programs-in-place.ts")
    );
    claude = await fakeClaude(files, brain, () => standing);
    codex = await fakeCodex(files, {
      answer: () => ({ text: "Respondo pelo ChatGPT.", used: [30, 12] }),
      settings: () => workspace,
      signIn: async () => await ana.signIn(),
    });
    asPublished(claude.bin);
    asPublished(codex.bin);
    grok = await fakeGrok(files, {
      answer: () => ({ text: "Respondo pelo Grok." }),
      signIn: async () => await ana.signIn(),
    });
    asPublished(grok.bin);
    chmodSync(files, 0o755);
    execFileSync("chmod", ["-R", "a+rX", files]);
    port = await freePort();
    browser = await chromium.launch({ headless: true });
  }, 600_000);

  afterAll(async () => {
    await browser?.close();
    spawnSync("docker", ["rm", "--force", container]);
    claude?.close();
    codex?.close();
    grok?.close();
    await service?.close();
    await admin?.end();
    if (files !== "") {
      rmSync(files, { force: true, recursive: true });
    }
    if (root !== "" && existsSync(path.join(root, "proof.json"))) {
      await cleanProof(root);
    }
  }, 120_000);

  it("connects accounts, answers through each, and says when one stops", async () => {
    await start();
    const page = await open(1280);
    // A command beside the server leaves its files as they are: the program it
    // is running from, above all.
    its("sh", "-c", "echo > /state/program && chmod 500 /state/program");
    await pair(page);
    await skipFirstSetup(page);
    expect(its("stat", "-c", "%a", "/state/program")).toBe("500");
    const profile = page.locator(".agent-page");
    const dialog = page.getByRole("dialog");
    for (const name of ["Lia", "Theo", "Caio", "Nina"]) {
      await makeAgent(page, name);
    }

    // ---------- connecting, with no terminal ----------
    await openPeople(page);
    const card = cardOf(page, "Contas de IA");
    await card.getByText("Nenhuma conta de IA está conectada ainda").waitFor();
    // One button, then the kind: no name to type.
    const add = async (kind: string): Promise<void> => {
      await card.getByRole("button", { name: "Adicionar conta" }).click();
      await dialog.getByRole("button", { name: kind }).click();
    };
    const paste = async (given: string): Promise<void> => {
      await dialog.getByLabel("Código da página").fill(given);
      await page.keyboard.press("Enter");
    };
    await card.getByRole("button", { name: "Adicionar conta" }).click();
    await dialog.getByRole("button", { name: "Chave de API" }).waitFor();
    await both(page, "account-choose");
    await dialog.getByRole("button", { name: /^Claude/u }).click();
    const link = dialog.getByRole("link", { name: "Entrar com Claude" });
    await link.waitFor();
    await expect(link.getAttribute("href")).resolves.toBe(PAGE);
    await expect(link.getAttribute("target")).resolves.toBe("_blank");
    await dialog.getByText("Vai aparecer como Claude de Ana.").waitFor();
    await expect(
      dialog.getByLabel("Código da página").getAttribute("type")
    ).resolves.toBe("text");
    // The rules in a line, and the whole of them on asking.
    const rules = dialog.getByText(
      /não permitem que uma assinatura atenda várias pessoas.*O e-mail da conta chega ao modelo/u
    );
    const rule = dialog.getByText(
      "A Anthropic não permite que uma assinatura atenda várias pessoas."
    );
    await rule.waitFor();
    await expect(rules.isVisible()).resolves.toBeFalsy();
    await account(page, "Claude de Ana").getByText("Entrando").waitFor();
    await both(page, "account-code");
    await dialog
      .getByRole("button", { name: "Ver as regras completas" })
      .click();
    await rules.waitFor();
    await both(page, "account-rules");
    // A code the program doesn't take is said, and another sign-in starts here.
    await paste(REFUSED);
    await dialog.getByRole("alert").waitFor();
    await both(page, "account-refused");
    await dialog.getByRole("button", { name: "Começar de novo" }).click();
    await link.waitFor();
    await paste(FIRST);
    await dialog.waitFor({ state: "detached" });
    await account(page, "Claude de Ana").getByText("Pronta").waitFor();
    // Ready, it asks for no sign-in.
    await expect(
      account(page, "Claude de Ana")
        .getByRole("button", { name: "Entrar" })
        .count()
    ).resolves.toBe(0);

    // A second one of the same plan takes the next name.
    await add("Claude");
    await dialog.getByText("Vai aparecer como Claude de Ana 2.").waitFor();
    await link.waitFor();
    // A company's: said as it is connected, and with the account from then on.
    const company =
      "Conta de empresa: as regras do Claude definidas pelo administrador dela podem valer aqui, menos as que rodam comandos, e ele pode ter acesso às conversas.";
    standing = signedInTo("team");
    await paste(SECOND);
    await dialog.waitFor({ state: "detached" });
    standing = undefined;
    await page.getByText(`Assinatura conectada. ${company}`).waitFor();
    const team = account(page, "Claude de Ana 2");
    await team.getByText("Pronta").waitFor();
    await team.getByText(company, { exact: true }).waitFor();
    await expect(
      account(page, "Claude de Ana").getByText("Conta de empresa").count()
    ).resolves.toBe(0);
    await both(page, "account-company");

    // ChatGPT's page takes the code instead, and the dialog ends by itself.
    await add("ChatGPT");
    await dialog
      .getByText("A OpenAI não deixa pôr a sua conta à disposição")
      .waitFor();
    await dialog.getByText(USER_CODE).waitFor();
    const chatgpt = dialog.getByRole("link", { name: "Entrar com ChatGPT" });
    await expect(chatgpt.getAttribute("href")).resolves.toBe(DEVICE_PAGE);
    await expect(dialog.getByLabel("Código da página").count()).resolves.toBe(
      0
    );
    await both(page, "account-device");
    ana.acts(null);
    await dialog
      .getByText("A entrada terminou antes de ser concluída.")
      .waitFor();
    const again = async (): Promise<void> => {
      ana = new Person();
      await dialog.getByRole("button", { name: "Começar de novo" }).click();
      await dialog.getByText(USER_CODE).waitFor();
      ana.acts(CHATGPT);
    };
    workspace = { requirements: { hooks: {} } };
    await again();
    await dialog
      .getByText("O workspace dessa conta impõe configurações")
      .waitFor();
    await both(page, "account-managed");
    workspace = {};
    await again();
    await dialog.waitFor({ state: "detached" });
    await account(page, "ChatGPT de Ana").getByText("Pronta").waitFor();

    // Grok's opens with the code in it, and asks the person to compare them.
    ana = new Person();
    await add("Grok");
    await dialog.getByText("Os termos da xAI podem não permitir").waitFor();
    await dialog.getByText(GROK_CODE).waitFor();
    await expect(
      dialog.getByRole("link", { name: "Entrar com Grok" }).getAttribute("href")
    ).resolves.toBe(GROK_PAGE);
    await both(page, "account-device-grok");
    ana.acts(GROK);
    await dialog.waitFor({ state: "detached" });
    await account(page, "Grok de Ana").getByText("Pronta").waitFor();

    // ---------- an account and a model for each agent ----------
    const ids = await admin.query<{ id: string; name: string }>(
      "SELECT id, name FROM ai_accounts"
    );
    const idOf = (name: string): string =>
      ids.rows.find((r) => r.name === name)?.id ?? "";
    const openAgent = async (name: string): Promise<void> => {
      const row = page.locator(".agent-row", { hasText: name });
      await row.hover();
      await row.locator(".agent-row__gear").click();
    };
    const pick = async (
      agent: string,
      name: string,
      [model, called] = ["anthropic claude-sonnet-5-6", "Claude Sonnet 5.6"]
    ): Promise<void> => {
      await openAgent(agent);
      await profile
        .getByLabel("Modelo de IA")
        .selectOption(`${model} ${idOf(name)}`);
      await profile.getByLabel("Modelo de IA").scrollIntoViewIfNeeded();
      await shot(page, `account-agent-${agent.toLowerCase()}-1280`);
      await expect(
        profile
          .getByLabel("Modelo de IA")
          .locator("option:checked")
          .textContent()
      ).resolves.toBe(`${called}, ${name}`);
      const save = page.locator(".agent-page__save");
      await save.getByRole("button", { name: "Salvar" }).click();
      await save.waitFor({ state: "detached" });
      await openPeople(page);
    };
    await pick("Lia", "Claude de Ana");
    await pick("Theo", "Claude de Ana 2");
    await pick("Caio", "ChatGPT de Ana", ["openai gpt-6.2-sol", "GPT-6.2 Sol"]);
    await pick("Nina", "Grok de Ana", ["xai grok-4.6", "Grok 4.6"]);
    await account(page, "Claude de Ana").getByText("1 agente").waitFor();

    // ---------- the service, for one of them ----------
    await cardOf(page, "Conectores")
      .getByRole("button", { name: "Conectar serviço" })
      .click();
    await dialog
      .getByRole("button", { name: "Conectar pelo endereço" })
      .click();
    await dialog.getByLabel("Endereço do servidor MCP").fill(service.url);
    await dialog.getByLabel("Nome aqui").fill("Linear");
    await dialog.locator("select").selectOption("token");
    await dialog.getByLabel("Token", { exact: true }).fill(TOKEN);
    await page.keyboard.press("Enter");
    await dialog.waitFor({ state: "detached" });
    await page
      .locator("[data-connection]", { hasText: "Linear" })
      .getByRole("button", { name: "Gerenciar" })
      .click();
    await dialog.getByLabel("Lia").selectOption("write");
    await page
      .locator("[data-connection]", { hasText: "Linear" })
      .getByText("1 agente")
      .waitFor();
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });

    // ---------- answers ----------
    const openDm = async (name: string): Promise<void> => {
      await openDmOn(page, name);
    };
    const say = async (words: string): Promise<void> => {
      await sayOn(page, words);
    };
    const wrote = (): number =>
      service.calls.filter((c) => c.name === "create_issue").length;
    service.answers.search_issues = () =>
      text("Tarefa 7: revisar o contrato de exemplo, sem responsável.");
    service.answers.create_issue = () => text("Criada");

    await openDm("Theo");
    await say("Bom dia");
    await page.getByText("Respondo por second.").waitFor();
    await openDm("Caio");
    await say("Bom dia");
    await page.getByText("Respondo pelo ChatGPT.").waitFor();
    await openDm("Nina");
    await say("Bom dia");
    await page.getByText("Respondo pelo Grok.").waitFor();
    await openDm("Lia");
    await say("O que está aberto no Linear sobre o contrato?");
    await page
      .getByText("Encontrei: Tarefa 7: revisar o contrato")
      .first()
      .waitFor();
    await shot(page, "account-read-1280");
    // A change waits for a person, and runs once.
    await say("Crie uma tarefa para o contrato");
    const pending = page.locator(".approval--pending");
    await pending.waitFor();
    await expect(pending.textContent()).resolves.toContain(
      '"titulo": "Revisar o contrato de exemplo"'
    );
    expect(wrote()).toBe(0);
    await both(page, "account-approval");
    await pending.getByRole("button", { name: "Aprovar" }).click();
    await page.getByText("O serviço confirmou.").waitFor();
    expect(wrote()).toBe(1);
    // Held as in production, each call saw its own account and no settings of
    // the server.
    expect(claude.calls.length).toBeGreaterThan(3);
    expect(codex.calls).toHaveLength(1);
    expect(grok.calls).toHaveLength(1);
    for (const call of [...claude.calls, ...codex.calls, ...grok.calls]) {
      expect([FIRST, SECOND, CHATGPT, GROK]).toContain(call.account);
      expect(
        Object.keys(call.env).filter(
          (name) => name.startsWith("TUCANO_") && name !== "TUCANO_MCP_URL"
        )
      ).toStrictEqual([]);
      expect(JSON.stringify(call.env)).not.toContain(db.secrets.adminPassword);
    }

    // ---------- the plan's limit, and a sign-in that no longer holds ----------
    failing.set(FIRST, {
      error: "rate_limit",
      resetsAt: Math.floor(Date.now() / 1000) + 3600,
    });
    await say("E agora?");
    await page
      .getByText(
        "a assinatura que eu uso chegou ao limite do plano. Ele renova"
      )
      .waitFor();
    await both(page, "account-limit-chat");
    // The other account goes on.
    await openDm("Theo");
    await say("Continua aí?");
    await expect
      .poll(async () => await page.getByText("Respondo por second.").count())
      .toBeGreaterThan(1);
    failing.set(SECOND, { error: "authentication_failed", over: true });
    await say("E agora?");
    await openPeople(page);
    await account(page, "Claude de Ana").getByText("No limite").waitFor();
    await account(page, "Claude de Ana 2")
      .getByText("Precisa entrar de novo")
      .waitFor();
    const last = page.locator("[data-account]").last();
    await both(page, "accounts", last);
    for (const [language, name, title, people] of [
      ["en", "English", "AI accounts", "Pessoas e papéis"],
      ["tr", "Türkçe", "Yapay zekâ hesapları", "People and roles"],
      ["pt", "Português", "Contas de IA", "People and roles"],
    ] as const) {
      await page.getByRole("button", { name: people }).click();
      await page
        .getByRole("radiogroup", { name: "Idioma · Language" })
        .getByRole("radio", { exact: true, name })
        .click();
      await cardOf(page, title).waitFor();
      await both(page, `accounts-${language}`, last);
    }

    // Signed in to again, it answers.
    failing.delete(SECOND);
    await account(page, "Claude de Ana 2")
      .getByRole("button", { name: "Entrar de novo" })
      .click();
    await link.waitFor();
    // Signing in again says the rules too.
    await rule.waitFor();
    await both(page, "account-again");
    await paste(SECOND);
    await dialog.waitFor({ state: "detached" });
    await account(page, "Claude de Ana 2").getByText("Pronta").waitFor();

    // ---------- renaming ----------
    const rename = account(page, "Grok de Ana").getByRole("button", {
      name: "Renomear",
    });
    const named = page.getByRole("textbox", {
      name: "Novo nome para Grok de Ana",
    });
    await rename.click();
    await expect(focused(named)).resolves.toBeTruthy();
    await both(page, "account-rename", named);
    await named.press("Escape");
    await named.waitFor({ state: "detached" });
    await expect(focused(rename)).resolves.toBeTruthy();
    await rename.click();
    await named.fill("claude de ana");
    await named.press("Enter");
    await account(page, "Grok de Ana")
      .getByRole("alert")
      .getByText("Já existe uma conta chamada claude de ana.")
      .waitFor();
    await both(page, "account-rename-taken", named);
    await named.fill("Grok pessoal");
    await named.press("Enter");
    const renamed = account(page, "Grok pessoal");
    await renamed.waitFor();
    await expect(
      focused(renamed.getByRole("button", { name: "Renomear" }))
    ).resolves.toBeTruthy();

    // ---------- removing ----------
    expect(folders()).toStrictEqual(ids.rows.map((r) => r.id).toSorted());
    await account(page, "Claude de Ana")
      .getByRole("button", { name: "Remover" })
      .click();
    await both(page, "account-remove");
    await dialog.getByRole("button", { name: "Remover" }).click();
    await account(page, "Claude de Ana").waitFor({ state: "detached" });
    await expect
      .poll(folders)
      .toStrictEqual(
        ["Claude de Ana 2", "ChatGPT de Ana", "Grok de Ana"]
          .map(idOf)
          .toSorted()
      );
    const before = claude.calls.length;
    await openDm("Lia");
    await say("Ainda responde?");
    await page.getByText("não está conectado").first().waitFor();
    expect(claude.calls).toHaveLength(before);

    // ---------- what is a secret stayed one ----------
    const kept = await admin.query<{ all: string }>(
      "SELECT (SELECT string_agg(a::text, '') FROM ai_accounts a) || (SELECT coalesce(string_agg(t::text, ''), '') FROM activity t) AS all"
    );
    const places = [
      sent,
      logs(),
      await page.content(),
      kept.rows[0]?.all ?? "",
    ];
    for (const place of places) {
      for (const secret of SECRETS) {
        expect(place).not.toContain(secret);
      }
      expect(place).not.toContain("raw words of the program");
    }
    expect(errors).toStrictEqual([]);
  }, 300_000);

  // Goes on where the one above ended: Theo answers through Claude de Ana 2, of
  // the owner.
  it("answers its person alone until they say so, and nobody once they are suspended", async () => {
    await admin.query(
      "INSERT INTO people (id, name, role, created_at) VALUES ('person-bia', 'Bia Ficticia', 'admin', 1)"
    );
    const ours = await open(1280);
    await enter(ours);
    const bia = await open(1280);
    await enter(bia, "Bia Ficticia");
    const refused = "a assinatura escolhida para mim não atende todo mundo";
    const answers = (page: Page, name: string): Locator =>
      account(page, name).getByLabel("Responde");
    const before = calls();

    // ---------- what each of them reads ----------
    await openPeople(ours);
    await account(ours, "Claude de Ana 2").getByText("Sua ·").waitFor();
    await expect(answers(ours, "Claude de Ana 2").inputValue()).resolves.toBe(
      "owner"
    );
    await both(ours, "audience-mine", account(ours, "Claude de Ana 2"));
    const theo = ours.locator(".agent-row", { hasText: "Theo" });
    await theo.hover();
    await theo.locator(".agent-row__gear").click();
    const warning = ours
      .locator(".agent-page")
      .getByText("Claude de Ana 2 responde só a você.");
    await warning.waitFor();
    await both(ours, "audience-agent", warning);
    await openPeople(ours);
    await openPeople(bia);
    const theirs = account(bia, "Claude de Ana 2");
    await theirs.getByText("De Ana Ficticia").waitFor();
    // Nothing to choose there: only its person widens it.
    await theirs.getByText("Só para Ana Ficticia").waitFor();
    await expect(answers(bia, "Claude de Ana 2").count()).resolves.toBe(0);
    await expect(
      theirs.getByRole("button", { name: "Entrar" }).count()
    ).resolves.toBe(0);
    await both(bia, "audience-theirs", theirs);

    // ---------- refused, with no word of whose it is ----------
    await openDmOn(bia, "Theo");
    await sayOn(bia, "Bom dia");
    const note = bia.getByText(refused);
    await note.waitFor();
    await expect(note.textContent()).resolves.not.toMatch(/Ana|Claude|max/u);
    await both(bia, "audience-refused");
    expect(calls()).toBe(before);

    // ---------- widened by its person, who reads what it means first ----------
    const dialog = ours.getByRole("dialog");
    await answers(ours, "Claude de Ana 2").selectOption("everyone");
    await dialog.getByText("envia o e-mail da sua conta ao modelo").waitFor();
    await both(ours, "audience-confirm");
    await dialog.getByRole("button", { name: "Cancelar" }).click();
    await dialog.waitFor({ state: "detached" });
    await expect(answers(ours, "Claude de Ana 2").inputValue()).resolves.toBe(
      "owner"
    );
    await answers(ours, "Claude de Ana 2").selectOption("everyone");
    await dialog.getByRole("button", { name: "Responder a todos" }).click();
    await dialog.waitFor({ state: "detached" });
    await expect
      .poll(async () => await answers(ours, "Claude de Ana 2").inputValue())
      .toBe("everyone");
    await both(ours, "audience-everyone", account(ours, "Claude de Ana 2"));
    await sayOn(bia, "E agora?");
    await bia.getByText("Respondo por second.").waitFor();

    // Any administrator takes it back, and can't give it again.
    await openPeople(bia);
    await answers(bia, "Claude de Ana 2").selectOption("owner");
    await theirs.getByText("Só para Ana Ficticia").waitFor();
    await expect(answers(bia, "Claude de Ana 2").count()).resolves.toBe(0);

    // ---------- suspending its person ends what runs ----------
    const third = `${GOOD}third-MM13`;
    await cardOf(bia, "Contas de IA")
      .getByRole("button", { name: "Adicionar conta" })
      .click();
    const hers = bia.getByRole("dialog");
    await hers.getByRole("button", { name: /^Claude/u }).click();
    await hers.getByLabel("Código da página").fill(third);
    await bia.keyboard.press("Enter");
    await hers.waitFor({ state: "detached" });
    await answers(bia, "Claude de Bia").selectOption("everyone");
    await hers.getByRole("button", { name: "Responder a todos" }).click();
    await hers.waitFor({ state: "detached" });
    await admin.query(
      "UPDATE agents SET ai_provider = 'anthropic', ai_model = 'claude-sonnet-5-6', ai_account = (SELECT id FROM ai_accounts WHERE name = 'Claude de Bia') WHERE name = 'Lia'"
    );
    failing.set(third, { hang: true });
    const running = calls();
    await openDmOn(ours, "Lia");
    await sayOn(ours, "Bom dia");
    await expect.poll(calls).toBe(running + 1);
    await openPeople(ours);
    await ours.getByRole("button", { name: /^Suspender/u }).click();
    await dialog.getByRole("button", { name: "Suspender conta" }).click();
    await dialog.waitFor({ state: "detached" });
    await account(ours, "Claude de Bia")
      .getByText("Não responde a ninguém enquanto o acesso de Bia")
      .waitFor();
    await account(ours, "Claude de Bia").getByText("Parada").waitFor();
    await ours.locator(".toast__close").click();
    await both(ours, "audience-nobody", account(ours, "Claude de Bia"));
    await openDmOn(ours, "Lia");
    await ours.getByText(refused).waitFor();

    // ---------- back, and then a member: it answers them alone, and is theirs ----------
    await openPeople(ours);
    await ours.getByRole("button", { name: "Reativar Bia Ficticia" }).click();
    await dialog.getByRole("button", { name: "Pronto" }).click();
    await dialog.waitFor({ state: "detached" });
    await account(ours, "Claude de Bia")
      .getByText("Só para Bia Ficticia")
      .waitFor();
    await enter(bia, "Bia Ficticia");
    await openPeople(bia);
    await expect(answers(bia, "Claude de Bia").inputValue()).resolves.toBe(
      "owner"
    );
    await ours.getByLabel("Papel de Bia Ficticia").selectOption("member");
    const kept = cardOf(bia, "Suas assinaturas");
    await kept.waitFor();
    await expect(cardOf(bia, "Contas de IA").count()).resolves.toBe(0);
    // Theirs alone: the card shows all it was sent, and Ana's two are not there.
    await expect(kept.locator("[data-account]").count()).resolves.toBe(1);
    const own = account(bia, "Claude de Bia");
    await own.getByText("Só para mim").waitFor();
    await expect(
      own.getByRole("button", { name: "Entrar" }).count()
    ).resolves.toBe(0);
    await both(bia, "audience-member", kept);
    await own.getByRole("button", { name: "Remover" }).click();
    await hers.getByRole("button", { name: "Remover" }).click();
    await kept.waitFor({ state: "detached" });
    await account(ours, "Claude de Bia").waitFor({ state: "detached" });
    expect(errors).toStrictEqual([]);
  }, 300_000);

  it("connects the owner's own subscription from the first setup, which answers nobody else", async () => {
    // As a new installation is: nothing connected, made or ever put off.
    const before = await open(1280);
    await enter(before);
    await openPeople(before);
    for (const name of ["Claude de Ana 2", "ChatGPT de Ana", "Grok pessoal"]) {
      await account(before, name)
        .getByRole("button", { name: "Remover" })
        .click();
      await before
        .getByRole("dialog")
        .getByRole("button", { name: "Remover" })
        .click();
      await account(before, name).waitFor({ state: "detached" });
    }
    await before.context().close();
    await admin.query(
      "TRUNCATE agents, activity, ai_default CASCADE; UPDATE people SET prefs = prefs - 'firstSetup'"
    );
    const mine = `${GOOD}fourth-OO15`;
    const page = await open(1280);
    await pair(page);
    const setup = page.locator(".first-setup");
    const go = setup.getByRole("button", { name: "Continuar" });
    await setup.getByLabel("Nome do agente").waitFor();
    await go.click();
    await page
      .getByRole("heading", { name: "Quem vai falar com Lia?" })
      .waitFor();
    await setup.getByRole("radio", { name: "Só eu" }).check();
    await go.click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: /^Claude/u }).click();
    await dialog.getByLabel("Código da página").fill(mine);
    await page.keyboard.press("Enter");
    const questions = page.getByRole("region", {
      name: "Comece por uma destas ou escreva a sua.",
    });
    await questions.waitFor();
    await expect(setup.count()).resolves.toBe(0);
    await both(page, "first-setup-mine");
    await questions.getByRole("button").first().click();
    await page.getByText("Respondo por fourth.").waitFor();

    // What the setup said before the choice holds.
    await admin.query(
      "INSERT INTO people (id, name, role, created_at) VALUES ('person-rui', 'Rui Ficticio', 'admin', 1)"
    );
    const rui = await open(1280);
    await enter(rui, "Rui Ficticio");
    await expect(
      rui.locator(".first-setup, .email-banner").count()
    ).resolves.toBe(0);
    await openDmOn(rui, "Lia");
    await sayOn(rui, "Bom dia");
    await rui
      .getByText("a assinatura escolhida para mim não atende todo mundo")
      .waitFor();
    expect(errors).toStrictEqual([]);
  }, 180_000);

  it("shows an answer while it is written, once, to whoever asked alone", async () => {
    const page = await open(1280);
    await enter(page);
    await openDmOn(page, "Lia");
    const dm = page.url();
    const rows = page.locator(".messages .msg--agent");
    const before = await rows.count();
    const writing = page.locator(".messages [aria-busy=true]");
    const [first, second, third] = [writes(), writes(), writes()];
    await sayOn(page, "Escreva um resumo");
    first({ goesOn: true, text: "O contrato tem **três partes**" });
    await writing.getByText("O contrato tem três partes").waitFor();
    await expect(writing.locator("strong").textContent()).resolves.toBe(
      "três partes"
    );
    await expect(rows.count()).resolves.toBe(before + 1);
    await both(page, "draft-light");
    await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
    await both(page, "draft-dark");
    await page.emulateMedia({ colorScheme: "light", reducedMotion: null });

    // Opened again half way: the same words, once, and they go on.
    await page.reload();
    await writing.getByText("O contrato tem três partes").waitFor();
    await expect(rows.count()).resolves.toBe(before + 1);
    second({ goesOn: true, text: " e um anexo" });
    await writing.getByText("O contrato tem três partes e um anexo").waitFor();
    third({ text: ", assinado." });
    await rows.getByText("três partes e um anexo, assinado.").waitFor();
    await writing.waitFor({ state: "detached" });
    await expect(rows.count()).resolves.toBe(before + 1);
    // The one read while it was written is on the screen already: it doesn't come in again.
    await expect(
      rows
        .filter({ hasText: "assinado." })
        .evaluate((e) => getComputedStyle(e).animationName)
    ).resolves.toBe("none");
    await both(page, "draft-done");
    await page.reload();
    await rows.getByText("três partes e um anexo, assinado.").waitFor();
    await expect(rows.count()).resolves.toBe(before + 1);

    // In a channel it goes to a thread: the words show there alone, and the channel says who is at work.
    const [half1, half2] = [writes(), writes()];
    await page.locator(".sidebar").getByText("geral", { exact: true }).click();
    await sayOn(page, "@lia escreva no canal");
    half1({ goesOn: true, text: "Uma resposta comprida ".repeat(12) });
    const atWork = page.locator(".messages .reply-rows .msg");
    await atWork.locator(".steps__now", { hasText: "Escrevendo" }).waitFor();
    await expect(page.getByText("Uma resposta comprida").count()).resolves.toBe(
      0
    );
    await both(page, "draft-channel");
    await atWork.getByRole("button", { name: "Ver thread" }).click();
    const thread = page.locator(".side-panel--thread");
    await thread.getByText("Uma resposta comprida").waitFor();
    await expect(atWork.count()).resolves.toBe(1);
    await both(page, "draft-thread");
    half2({ text: "que termina aqui." });
    await thread.getByText("que termina aqui.").waitFor();
    await atWork.waitFor({ state: "detached" });
    await expect(
      thread.getByText("Uma resposta comprida").count()
    ).resolves.toBe(1);
    await page.goto(dm);
    await page.locator(FIELD).waitFor();

    // Stopped: what wasn't published is gone, here and once opened again.
    const [half] = [writes(), writes()];
    await sayOn(page, "Agora outro");
    half({ goesOn: true, text: "Meia resposta" });
    await writing.getByText("Meia resposta").waitFor();
    await page.getByRole("button", { name: "Parar resposta" }).click();
    await writing.waitFor({ state: "detached" });
    await page.goto(dm);
    await page.locator(FIELD).waitFor();
    await expect(page.getByText("Meia resposta").count()).resolves.toBe(0);
    await expect(
      admin.query("SELECT 1 FROM messages WHERE text LIKE '%Meia resposta%'")
    ).resolves.toMatchObject({ rowCount: 0 });
    expect(errors).toStrictEqual([]);
  }, 180_000);
});
