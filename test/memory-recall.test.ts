import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { Db } from "../src/core/db";
import { callTool, fakeEngine } from "../src/core/engines/fake";
import type { Engine, Turn } from "../src/core/engines/types";
import { Gateway } from "../src/core/gateway";
import { Memories } from "../src/core/memory";
import { Runner } from "../src/core/runs";
import { PRODUCT } from "../src/shared/product";
import type { Agent, Memory, Settings } from "../src/shared/types";

const mem = (
  id: string,
  text: string,
  confirmedAt: number,
  scope = "me"
): Memory => ({
  id,
  scope,
  text,
  state: "active",
  origin: "me",
  messageIds: [],
  createdAt: confirmedAt,
  confirmedAt,
});
const filler = (i: number): Memory =>
  mem(
    `f${i}`,
    `Nota número ${i} sobre um assunto qualquer do trabalho, ${"longa ".repeat(30)}`,
    1_000 + i
  );

describe("older memories a message is about", () => {
  const ready = { installed: true, loggedIn: true };
  const settings: Settings = {
    workspaceName: "Edu",
    context: "",
    engines: {
      claude: ready,
      codex: ready,
      opencode: ready,
      pi: ready,
      antigravity: ready,
      cursor: ready,
      grok: ready,
      cline: ready,
      hermes: ready,
      endpoint: ready,
      copilot: ready,
      dsh: ready,
    },
    routerModel: "haiku",
    memoryModel: "haiku",
    memoryLearning: "approve",
    defaultLimit: 1000,
    approvalTtlHours: 24,
    theme: "system",
    language: "pt",
  };
  const lia: Agent = {
    id: "a1",
    name: "Lia",
    handle: "lia",
    role: "",
    color: "sky",
    instructions: "",
    modelId: "sonnet",
    effort: "low",
    limit: 1_000_000,
    used: 0,
    grants: {},
    memory: "auto",
    computer: false,
    archived: false,
  };
  let db: Db;
  let gateway: Gateway;
  let runner: Runner;
  let sessions = false;
  const turns: Turn[] = [];
  const results: unknown[] = [];

  beforeEach(async () => {
    db = new Db(join(mkdtempSync(join(tmpdir(), "ad-db-")), "test.db"));
    db.saveAgent(lia);
    db.createConversation({
      id: "d1",
      kind: "dm",
      name: "a1",
      members: ["a1"],
    });
    gateway = new Gateway();
    await gateway.start();
    turns.length = 0;
    results.length = 0;
    sessions = false;
    const claude: Engine = {
      id: "claude",
      get sessions() {
        return sessions;
      },
      async *run(turn) {
        turns.push(turn);
        if (turn.mcpUrl)
          results.push(
            await callTool(turn.mcpUrl, "search_memories", {
              query: "cupom campanha",
            })
          );
        yield {
          type: "done",
          text: "ok",
          usage: { inputTokens: 10, cacheReadTokens: 0, outputTokens: 1 },
        };
      },
    };
    const engines = {
      claude,
      codex: fakeEngine("codex"),
      opencode: fakeEngine("opencode"),
      pi: fakeEngine("pi"),
      antigravity: fakeEngine("antigravity"),
      cursor: fakeEngine("cursor"),
      grok: fakeEngine("grok"),
      cline: fakeEngine("cline"),
      hermes: fakeEngine("hermes"),
      endpoint: fakeEngine("endpoint"),
      copilot: fakeEngine("copilot"),
      dsh: fakeEngine("dsh"),
    };
    const workDir = mkdtempSync(join(tmpdir(), "ad-work-"));
    const memory = new Memories({
      db,
      engines,
      settings: async () => settings,
      emit: () => {},
      workDir,
    });
    runner = new Runner({
      db,
      engines,
      settings: async () => settings,
      emit: () => {},
      workDir,
      gateway,
      memory,
    });
  });

  afterEach(async () => {
    await gateway.stop();
  });

  it("an old memory the message is about comes with it, without a search", async () => {
    db.saveMemory(mem("z", "O cupom da campanha é ZEBRA", 1));
    for (let i = 0; i < 60; i++) db.saveMemory(filler(i));
    await runner.send("d1", "qual o cupom?");
    await runner.idle();
    const prompt = turns[0]!.prompt;
    expect(prompt.indexOf("ZEBRA")).toBeGreaterThan(
      prompt.indexOf("qual o cupom?")
    ); // next to the message, not in the live context
    expect(prompt).toContain(`Acrescentado pelo ${PRODUCT.displayName}`);
  });

  it("a kept session gets it with the new message, without the live context again", async () => {
    sessions = true;
    db.saveMemory(mem("z", "O cupom da campanha é ZEBRA", 1));
    for (let i = 0; i < 60; i++) db.saveMemory(filler(i));
    await runner.send("d1", "oi");
    await runner.idle();
    await runner.send("d1", "qual o cupom?");
    await runner.idle();
    expect(turns[0]!.prompt).not.toContain("ZEBRA");
    expect(turns[1]!.session?.resume).toBe(true);
    expect(turns[1]!.blocks).toHaveLength(1);
    expect(turns[1]!.blocks![0]).toMatch(/qual o cupom\?[\s\S]*ZEBRA/);
    await runner.send("d1", "obrigado");
    await runner.idle();
    expect(turns[2]!.session?.resume).toBe(true); // what was added isn't part of the message it compares
    expect(turns[2]!.prompt).not.toContain("ZEBRA");
  });

  it("what is private to someone else, or forgotten, is not brought", async () => {
    db.saveMemory({
      ...mem("p", "O cupom da campanha é ZEBRA", 1),
      privateTo: "someone-else",
    });
    db.saveMemory({
      ...mem("q", "O cupom antigo é GIRAFA", 1),
      state: "forgotten",
    });
    for (let i = 0; i < 60; i++) db.saveMemory(filler(i));
    await runner.send("d1", "qual o cupom?");
    await runner.idle();
    expect(turns[0]!.prompt).not.toMatch(/ZEBRA|GIRAFA/);
  });
});
