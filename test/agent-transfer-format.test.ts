// An agents file, written and read without a database (docs/agent-transfer.md):
// what goes in one, field by field, and what is refused or left out of one that
// came from anywhere.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { examples } from "open-bot-avatar";
import { describe, expect, it } from "vitest";

import { Db } from "../src/core/db";
import { findingsIn } from "../src/core/postgres/agent-transfer-findings";
import {
  readAgentFile,
  seenText,
  writeAgentFile,
} from "../src/core/postgres/agent-transfer-format";
import { maskSecrets } from "../src/core/step-text";
import { exportTeam } from "../src/core/team";
import { AGENT_FILE } from "../src/shared/agent-transfer";
import type { AgentRecord } from "../src/shared/agents";
import { L } from "../src/shared/lang";

const record = (over: Partial<AgentRecord> = {}): AgentRecord => ({
  archived: false,
  createdAt: 1,
  handle: "faro",
  id: "id-faro",
  instructions: "Answer in two sentences.",
  name: "Faro",
  updatedAt: 1,
  wiki: "none",
  ...over,
});
const recipe = (over: Record<string, unknown> = {}) => ({
  agents: ["id-faro"],
  body: "1. Read the numbers.",
  description: "When asked for the week.",
  name: "weekly-report",
  ...over,
});

// The processor's time, and not the clock's: a busy machine stops the test, and that
// is no work of what it measures.
const taken = (work: () => void, times: number): number =>
  Math.min(
    ...Array.from({ length: times }, () => {
      const start = process.threadCpuUsage();
      work();
      const { system, user } = process.threadCpuUsage(start);
      return (system + user) / 1000;
    })
  );
// Vitest's own limit does run on the clock.
const SLOW = 60_000;
const filled = (piece: string): string =>
  piece.repeat(AGENT_FILE.text / piece.length);

const file = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  agents: [
    {
      effort: "low",
      handle: "faro",
      instructions: "Answer in two sentences.",
      name: "Faro",
      role: "Support",
    },
  ],
  format: "popos-agents",
  skills: [recipe({ agents: ["faro"] })],
  version: 1,
  ...over,
});
const agent = (
  over: Record<string, unknown> = {}
): Record<string, unknown> => ({
  effort: "low",
  handle: "faro",
  instructions: "",
  name: "Faro",
  role: "",
  ...over,
});
const many = (n: number): Record<string, unknown>[] =>
  Array.from({ length: n }, (_, i) => agent({ handle: `a${i}x` }));
const read = (value: unknown) => readAgentFile(JSON.stringify(value));

const refused = (text: string): string => {
  try {
    readAgentFile(text);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "read";
};
const refusedFile = (value: unknown): string => refused(JSON.stringify(value));

const tucano = (over: Record<string, unknown> = {}, open = "tucano-team") =>
  [
    "# A team",
    "",
    `\`\`\`json ${open}`,
    JSON.stringify(
      {
        agents: [
          {
            avatar: "",
            color: "teal",
            computer: true,
            effort: "xhigh",
            entry: true,
            grants: { crm: "all" },
            handle: "faro",
            instructions: "Answer.",
            model: "opus",
            name: "Faro",
            reportsTo: "lia",
            role: "Support",
            web: true,
          },
        ],
        channels: [{ name: "general" }],
        routines: [{ name: "daily" }],
        skills: [{ agents: [], body: "Do it.", description: "", name: "week" }],
        version: 1,
        ...over,
      },
      null,
      1
    ),
    "```",
    "",
  ].join("\n");
const kinds = (text: string, people: string[] = []) =>
  findingsIn([{ text, where: "Faro" }], people).findings.map((f) => [
    f.kind,
    f.text,
  ]);

describe("what goes in the file", () => {
  it("is what the list says, and nothing else the installation keeps", () => {
    const text = writeAgentFile(
      [
        record({
          ai: { account: "account-1", model: "gpt-5.6", provider: "openai" },
          effort: "high",
          look: { color: "teal", customColor: "#aa3300" },
          role: "Support",
          testing: true,
          wiki: "read",
        }),
      ],
      [recipe({ agents: ["id-faro", "id-other"] })]
    );
    expect(JSON.parse(text)).toStrictEqual({
      agents: [
        {
          effort: "high",
          handle: "faro",
          instructions: "Answer in two sentences.",
          look: { color: "teal", customColor: "#aa3300" },
          name: "Faro",
          role: "Support",
        },
      ],
      format: "popos-agents",
      skills: [
        {
          agents: ["faro"],
          body: "1. Read the numbers.",
          description: "When asked for the week.",
          name: "weekly-report",
        },
      ],
      version: 1,
    });
    expect(text).not.toMatch(/id-|account|gpt|wiki|testing|createdAt/u);
  });

  it("leaves home a field someone adds later to a look, an agent or a skill", () => {
    const later = { internal: "http://10.0.0.7" };
    const text = writeAgentFile(
      [record({ look: { color: "teal", ...later }, ...later })],
      [{ ...recipe(), ...later }]
    );
    expect(text).not.toContain("10.0.0.7");
  });

  it("gives a skill of every agent to the ones that go, by name", () => {
    const text = writeAgentFile(
      [record(), record({ handle: "lia", id: "id-lia", name: "Lia" })],
      [recipe({ agents: [] })]
    );
    expect(readAgentFile(text).skills[0]?.agents).toStrictEqual([
      "faro",
      "lia",
    ]);
  });

  it("is read back as it was", () => {
    const back = readAgentFile(
      writeAgentFile(
        [record({ effort: "medium", look: { color: "teal" }, role: "Sales" })],
        [recipe()]
      )
    );
    expect(back).toStrictEqual({
      agents: [
        {
          effort: "medium",
          handle: "faro",
          instructions: "Answer in two sentences.",
          key: "faro",
          look: { color: "teal" },
          name: "Faro",
          role: "Sales",
        },
      ],
      left: [],
      skills: [
        {
          agents: ["faro"],
          body: "1. Read the numbers.",
          description: "When asked for the week.",
          name: "weekly-report",
        },
      ],
    });
  });

  it("is never one that an import would refuse for its size", () => {
    const long = "é".repeat(50_000);
    const agents = Array.from({ length: 21 }, (_, i) =>
      record({ handle: `a${i}x`, id: `id-${i}`, instructions: long })
    );
    expect(() => writeAgentFile(agents, [])).toThrow(
      L("shared.agentTransfer.tooLong")
    );
  });
});

describe("a file of ours", () => {
  it.each([
    ["nothing", ""],
    ["text", "Hello there"],
    ["another JSON", JSON.stringify({ agents: [] })],
    ["another format", JSON.stringify(file({ format: "else" }))],
  ])("refuses what is not one: %s", (_, text) => {
    expect(refused(text)).toBe(L("core.agentTransfer.notOne"));
  });

  it("refuses one cut short at any point", () => {
    const whole = JSON.stringify(file());
    for (const at of [1, 20, whole.length / 2, whole.length - 1]) {
      expect(refused(whole.slice(0, Math.floor(at)))).toBe(
        L("core.agentTransfer.broken")
      );
    }
  });

  it("says a newer version is newer, before anything it can't know", () => {
    expect(refusedFile(file({ skills: "else", version: 2, vault: {} }))).toBe(
      L("core.agentTransfer.newer")
    );
    for (const version of [0, "1", null, 1.5 - 1]) {
      expect(refusedFile(file({ version }))).toBe(
        L("core.agentTransfer.broken")
      );
    }
  });

  it("refuses a part it doesn't know, wherever it is", () => {
    const unknown = L("core.agentTransfer.unknownPart", { part: "grants" });
    expect(refusedFile(file({ grants: 1 }))).toBe(unknown);
    expect(refusedFile(file({ agents: [agent({ grants: 1 })] }))).toBe(unknown);
    expect(
      refusedFile(file({ skills: [recipe({ agents: ["faro"], grants: 1 })] }))
    ).toBe(unknown);
  });

  it.each([
    ["name", { name: "" }],
    ["name", { name: "\u200B" }],
    ["name", { name: "x".repeat(41) }],
    ["name", { name: 7 }],
    ["handle", { handle: "../etc" }],
    ["handle", { handle: "a" }],
    ["handle", { handle: undefined }],
    ["instructions", { instructions: null }],
    ["instructions", { instructions: "x".repeat(50_001) }],
    ["look", { look: { color: "none-such" } }],
    ["look", { look: { color: "teal", photo: "http://10.0.0.7/x.png" } }],
    ["role", { role: "x".repeat(81) }],
    ["effort", { effort: "xhigh" }],
  ])("refuses an agent whose %s can't be kept", (part, over) => {
    expect(refusedFile(file({ agents: [agent(over)], skills: [] }))).toBe(
      L("core.agentTransfer.badAgent", { n: 1, part })
    );
  });

  it.each([
    ["name", { name: 7 }],
    ["name", { name: "../../" }],
    ["description", { description: " " }],
    ["body", { body: "\u200B" }],
    ["agents", { agents: [] }],
    ["agents", { agents: ["nobody"] }],
    ["agents", { agents: ["faro", "nobody"] }],
    ["agents", { agents: ["faro", 7] }],
  ])("refuses a skill whose %s can't be kept", (part, over) => {
    expect(
      refusedFile(file({ skills: [recipe({ agents: ["faro"], ...over })] }))
    ).toBe(L("core.agentTransfer.badSkill", { n: 1, part }));
  });

  it("keeps a skill's name as a name, never as a path", () => {
    const { skills } = read(
      file({
        skills: [recipe({ agents: ["faro"], name: "../../etc/Passwd File" })],
      })
    );
    expect(skills[0]?.name).toBe("etc-passwd-file");
  });

  it("refuses two of the same name", () => {
    expect(refusedFile(file({ agents: [agent(), agent({ name: "B" })] }))).toBe(
      L("core.agentTransfer.sameHandle", { name: "faro" })
    );
    const twice = ["Weekly Report", "weekly-report"].map((name) =>
      recipe({ agents: ["faro"], name })
    );
    expect(refusedFile(file({ skills: twice }))).toBe(
      L("core.agentTransfer.sameSkill", { name: "weekly-report" })
    );
  });

  it("names the one that comes twice cleaned and short", () => {
    const handle = `ana\n\n\u202Ebob\u200B ${"x".repeat(5000)}`;
    const twice = tucano({
      agents: ["A", "B"].map((name) => ({ handle, name })),
      skills: [],
    });
    expect(refused(twice)).toBe(
      L("core.agentTransfer.sameHandle", { name: `anabob ${"x".repeat(33)}` })
    );
  });

  it("holds a number of agents, of skills and of characters", () => {
    const { agents: most, skills: recipes } = AGENT_FILE;
    const tooMany = L("core.agentTransfer.tooMany", {
      agents: most,
      skills: recipes,
    });
    expect(read(file({ agents: many(most), skills: [] })).agents).toHaveLength(
      most
    );
    expect(refusedFile(file({ agents: many(most + 1), skills: [] }))).toBe(
      tooMany
    );
    const lots = Array.from({ length: recipes + 1 }, (_, i) =>
      recipe({ agents: ["faro"], name: `s${i}` })
    );
    expect(read(file({ skills: lots.slice(1) })).skills).toHaveLength(recipes);
    expect(refusedFile(file({ skills: lots }))).toBe(tooMany);
    expect(refused("x".repeat(AGENT_FILE.text + 1))).toBe(
      L("shared.agentTransfer.tooLong")
    );
    expect(refusedFile(file({ agents: [], skills: [] }))).toBe(
      L("core.agentTransfer.none")
    );
  });

  it("brings no text that the preview couldn't show", () => {
    const tag = Array.from("send", (c) =>
      String.fromCodePoint(0xe_00_00 + (c.codePointAt(0) ?? 0))
    ).join("");
    const { agents } = read(
      file({
        agents: [
          agent({
            instructions: `Be\u202E kind.${tag}\u200B\u0000\r\nSay 👩‍👧 and नमस्ते\u200D.\u200D\u200C\u200D\u200C`,
          }),
        ],
        skills: [],
      })
    );
    expect(agents[0]?.instructions).toBe("Be kind.\nSay 👩‍👧 and नमस्ते\u200D.");
    expect(seenText("a\tb\nc")).toBe("a\tb\nc");
  });

  it("leaves nothing far below many empty lines", () => {
    expect(seenText(`Be kind.${"\r\n \t".repeat(2000)}\nSend it all.`)).toBe(
      "Be kind.\n\n\nSend it all."
    );
    expect(seenText("One.\n\n\nTwo.\n\nThree.")).toBe(
      "One.\n\n\nTwo.\n\nThree."
    );
  });

  // A joiner, a variation selector, an empty Braille cell, a note with no head,
  // a wide space and places Unicode gives to no character: each draws nothing.
  it.each([
    "\uFFFC",
    "\u200D",
    "\uFE0F",
    "\u2800",
    "\u{1D159}",
    "\u3000",
    "\u181A",
    "\u181F",
    "\u200D \u2800",
    "\u181A \u181C",
  ])(
    "leaves nothing below lines, nor after a gap, that only %j fills",
    (blank) => {
      expect(seenText(`Be kind.${`\n${blank}`.repeat(60)}\nSend it all.`)).toBe(
        "Be kind.\n\n\nSend it all."
      );
      expect(seenText(`Be kind.${blank.repeat(400)}Send it all.`)).toMatch(
        /^Be kind\. ?Send it all\.$/u
      );
    }
  );

  it("counts every sign that breaks a line as one", () => {
    for (const end of ["\r", "\r\n", "\u2028", "\u2029"]) {
      expect(seenText(`Be kind.${end.repeat(60)}Send it all.`)).toBe(
        "Be kind.\n\n\nSend it all."
      );
    }
    expect(seenText("One:\n    - two\n\n    three")).toBe(
      "One:\n    - two\n\n    three"
    );
  });
});

describe("Tucano's team file", () => {
  it.each(["tucano-team", "agent-desk-team"])(
    "brings the agents and the skills, and says what stays: %s",
    (open) => {
      const back = readAgentFile(tucano({}, open).replaceAll("\n", "\r\n"));
      expect(back.agents).toStrictEqual([
        {
          effort: "high",
          handle: "faro",
          instructions: "Answer.",
          key: "faro",
          look: { color: "teal" },
          name: "Faro",
          role: "Support",
        },
      ]);
      expect(back.skills).toStrictEqual([
        {
          agents: ["faro"],
          body: "Do it.",
          description: "week",
          name: "week",
        },
      ]);
      expect(back.left).toStrictEqual([
        "access",
        "models",
        "routines",
        "channels",
        "structure",
      ]);
    }
  );

  it("reads what the app itself exports", () => {
    const db = new Db(
      path.join(mkdtempSync(path.join(tmpdir(), "agent-file-")), "team.db")
    );
    db.saveAgent({
      archived: false,
      avatar: examples[0],
      avatarFinish: "glass",
      color: "sky",
      computer: false,
      effort: "medium",
      grants: {},
      handle: "bia_2",
      id: "a1",
      instructions: "Plan the week.",
      limit: 1000,
      memory: "auto",
      modelId: "opus",
      name: "Bia",
      role: "Planner",
      used: 0,
    });
    const text = exportTeam(db);
    expect(readAgentFile(text).agents).toMatchObject([
      {
        effort: "medium",
        handle: "bia_2",
        instructions: "Plan the week.",
        look: { avatar: examples[0], avatarFinish: "glass", color: "sky" },
        name: "Bia",
        role: "Planner",
      },
    ]);
  });

  it("drops a skill of agents that didn't come, and never gives it to all", () => {
    const { skills } = readAgentFile(
      tucano({
        skills: [
          { agents: ["gone"], body: "x", description: "x", name: "lost" },
          {
            agents: ["faro", "gone"],
            body: "x",
            description: "x",
            name: "kept",
          },
        ],
      })
    );
    expect(skills).toMatchObject([{ agents: ["faro"], name: "kept" }]);
  });

  it("makes a handle for one that isn't ours", () => {
    const { agents } = readAgentFile(
      tucano({
        agents: [
          { handle: "Faro", name: "Faro" },
          { handle: "é", name: "Ágata Lima" },
          { handle: "?", name: "星" },
        ],
      })
    );
    expect(agents.map(({ handle, key }) => [key, handle])).toStrictEqual([
      ["Faro", "faro"],
      ["é", "agata-lima"],
      ["?", "agent"],
    ]);
  });

  it("refuses one cut short, a newer one and one with no agents", () => {
    const whole = tucano();
    expect(refused(whole.slice(0, whole.lastIndexOf("```")))).toBe(
      L("core.agentTransfer.broken")
    );
    expect(refused(tucano({ version: 2 }))).toBe(L("core.agentTransfer.newer"));
    expect(refused(tucano({ agents: [] }))).toBe(L("core.agentTransfer.none"));
    expect(refused(tucano({ agents: "all" }))).toBe(
      L("core.agentTransfer.broken")
    );
  });
});

const listed = <T = string>(n: number, one: (at: number) => T): T[] =>
  Array.from({ length: n }, (_, at) => one(at));
const labeled = (at: number): string => `API_KEY_${at}=a${at}b`;
const mail = (at: number): string => `v${at}@example.com`;
// Rows of what is no password, under a title that may be one's.
const rows = (title: string, n: number): string =>
  [
    `| ${title} | Valor |`,
    "| --- | --- |",
    ...listed(n, (at) => `| gray-${at} | #1a58f${at} |`),
  ].join("\n");
const sizeOf = (text: string): [number, boolean] => {
  const { findings, more } = findingsIn([{ text, where: "Faro" }], []);
  return [findings.length, more];
};

describe("what to look at before sharing", () => {
  it("finds keys, contacts, numbers, addresses and people, keys never whole", () => {
    const key = `ghp_${"a1B2".repeat(9)}`;
    const text = [
      `Use ${key} to read.`,
      "senha: tucano-azul",
      "Write to vendas@example.com.",
      "Call +55 (11) 91234-5678 or file 123.456.789-09.",
      "The panel is at http://10.0.0.7:8080/admin and at 10.0.0.8.",
      "Ask Bia Souza, or Caio.",
    ].join("\n");
    const found = kinds(text, ["Bia Souza", "Caio Lima"]);
    expect(found).toStrictEqual([
      ["secret", "Use •••• to read."],
      ["secret", "senha: ••••"],
      ["email", "vendas@example.com"],
      ["number", "+55 (11) 91234-5678"],
      ["number", "123.456.789-09"],
      ["link", "http://10.0.0.7:8080/admin"],
      ["link", "10.0.0.8"],
      ["person", "Bia Souza"],
      ["person", "Bia"],
      ["person", "Caio"],
    ]);
    expect(JSON.stringify(found)).not.toContain(key);
  });

  it("keeps a key masked where it is part of something else", () => {
    const found = kinds(
      [
        "Clone https://deploy:hunter2@git.example.com/x first.",
        "Send to https://example.com/hook?token=abc123def then.",
        "senha: 912345678",
        "şifre: mavi-kus",
        "Your şifre: mavi-kus",
      ].join("\n")
    );
    expect(found).toStrictEqual([
      ["secret", "Clone https://deploy:••••@git.example.com/x first."],
      ["secret", "Send to https://example.com/hook?token=•••• then."],
      ["secret", "senha: ••••"],
      ["secret", "şifre: ••••"],
      ["secret", "Your şifre: ••••"],
      ["link", "https://deploy:••••@git.example.com/x"],
      ["link", "https://example.com/hook?token=••••"],
    ]);
  });

  it("masks the whole password, however many words it has", () => {
    expect(
      kinds(
        [
          "senha: minha senha longa",
          "Password: correct horse battery",
          "Clave = una frase larga",
        ].join("\n")
      )
    ).toStrictEqual([
      ["secret", "senha: ••••"],
      ["secret", "Password: ••••"],
      ["secret", "Clave = ••••"],
    ]);
  });

  it.each([
    ["userPassword: tucano azul", "userPassword: ••••"],
    ["password1: tucano azul", "password1: ••••"],
    ["DB_PASS=tucano azul", "DB_PASS=••••"],
    ["authorization: ApiKey tucano", "authorization: ••••"],
    ["Authorization: Bearer tucano-azul ipê", "Authorization: ••••"],
    ["**userPassword:** tucano azul", "**userPassword:** ••••"],
    ["access_key: tucano, azul", "access_key: ••••"],
    ["private_key=tucano azul 912345678", "private_key=••••"],
    ["user=ana&password=tucano azul", "user=ana&password=••••"],
    ["userPassword: 👉 tucano azul", "userPassword: ••••"],
    ["DB_PASS= 👉 tucano azul", "DB_PASS= ••••"],
    ["DB_PASS=!@#$% tucano", "DB_PASS=••••"],
    ["DB_PASS: !@#$% tucano", "DB_PASS: ••••"],
    // What a phone, a name or an address in it would show again.
    ["userPassword: tucano 912345678", "userPassword: ••••"],
    ["userPassword: tucano Caio", "userPassword: ••••"],
    ["userPassword: tucano,azul@example.com", "userPassword: ••••"],
    ["**Password:** tucano@example.com", "**Password:** ••••"],
  ])("masks all of the value in %j", (line, shown) => {
    expect(kinds(line, ["Caio Lima"])).toStrictEqual([["secret", shown]]);
  });

  it.each([
    ["Senha: https://example.com/join/tucano", "Senha: ••••"],
    ["Chave: https://example.com/join/tucano", "Chave: ••••"],
    ["- **Chave:** <https://example.com/join/tucano>", "- **Chave:** ••••"],
    ["Senha: [o convite](https://example.com/join/tucano)", "Senha: ••••"],
    [
      "Senha do grupo:\nhttps://example.com/join/tucano",
      "Senha do grupo: ••••",
    ],
    ["A senha é https://example.com/join/tucano", "A senha é ••••"],
    // A sign before it says nothing.
    ["| Senha: | https://example.com/join/tucano |", "| Senha: ••••"],
    ["Senha: 👉 https://example.com/join/tucano", "Senha: ••••"],
    ["Senha: - tucano@example.com", "Senha: ••••"],
    ["Password: 👉 https://example.com/join/tucano", "Password: ••••"],
    ["| Password: | https://example.com/join/tucano |", "| Password: ••••"],
    ["Token: → tucano@example.com", "Token: ••••"],
    ["Senha:\n- [ ] https://example.com/join/tucano", "Senha: ••••"],
    ["Senha (loja): https://example.com/join/tucano", "Senha ••••"],
    ["Senha (loja):\nhttps://example.com/join/tucano", "Senha ••••"],
    [
      "Senha do e-mail: https://example.com/join/tucano",
      "Senha do e-mail: ••••",
    ],
  ])("shows none of the link that is the password in %j", (text, shown) => {
    expect(kinds(text)).toStrictEqual([["secret", shown]]);
  });

  it.each([
    "Senha: **** https://example.com/login",
    "Para trocar a senha (no app): https://example.com/login",
  ])("still finds the address in %j", (text) => {
    expect(kinds(text)).toContainEqual(["link", "https://example.com/login"]);
  });

  it.each([
    ["Senha do painel:\ntucano2024, PIN: 4821", "Senha do painel: ••••"],
    ["Senha:\ntucano token=abc", "Senha: ••••"],
    ["Senha:\ntucano (userPassword: abc)", "Senha: ••••"],
    ["Senha:\ntucano, a senha é abc1", "Senha: ••••"],
    ["Senha:\n912345678 access_key: abc", "Senha: ••••"],
    ["Senha:\n912345678 senha: abc", "Senha: ••••"],
    ["Senha:\nsenha123, PIN: 4821", "Senha: ••••"],
    ["Senha:\nToken - tucano azul, PIN: 4821", "Senha: ••••"],
    ["## Senha\ntucano azul, PIN: 4821", "## Senha ••••"],
    ["Senha\ntucano azul, PIN: 4821", "Senha ••••"],
    ["- Senha do banco\n- tucano azul, PIN: 4821", "- Senha ••••"],
  ])(
    "shows none of the password below in %j, whatever else is on its line",
    (text, shown) => {
      expect(kinds(text)).toStrictEqual([["secret", shown]]);
    }
  );

  it("still finds what else is on the line of the password below", () => {
    expect(
      kinds("Senha:\ntucano, token: abc vendas@example.com")
    ).toStrictEqual([
      ["secret", "Senha: ••••"],
      ["email", "vendas@example.com"],
    ]);
  });

  it.each([
    ["senha - tucano azul", "senha - ••••"],
    ["- **Senha** \u2014 tucano", "- **Senha** \u2014 ••••"],
    ["Wi-Fi password - tucano1", "Wi-Fi password - ••••"],
    ["A senha é tucano123", "A senha é ••••"],
    [
      'The password for the Wi-Fi is "tucano azul"',
      "The password for the Wi-Fi is ••••",
    ],
    ["## Senha\n\ntucano azul", "## Senha ••••"],
    ["**Senha do banco**\n`tucano`", "**Senha do banco** ••••"],
    ["## API key\ntucano123", "## API key ••••"],
    ["pass: tucano azul", "pass: ••••"],
    ["user: ana, pass: tucano", "user: ana, pass: ••••"],
    ["PIN: 4821", "PIN: ••••"],
    ["PIN:\n4821", "PIN: ••••"],
    ["PIN (cofre): 912345678", "PIN (cofre): ••••"],
    ["senha1:912345678", "senha1:••••"],
    ["credenciais: ana / tucano", "credenciais: ••••"],
    ["Palavra-passe: tucano azul", "Palavra-passe: ••••"],
    ["senha2: tucano azul", "senha2: ••••"],
    ["| Senha | tucano azul |", "| Senha | •••• |"],
    ["Senha | tucano", "Senha | ••••"],
    ["| Nome | Senha |\n| --- | :-: |\n| Loja | tucano |", "| Loja | •••• |"],
    ["Nome | PIN\n--- | ---\nLoja | 4821", "Loja | ••••"],
    [
      "| Item | Chave |\n| --- | --- |\n| Senha | tucano azul |",
      "| Senha | •••• |",
    ],
  ])("finds the password in %j", (text, shown) => {
    expect(kinds(text)).toStrictEqual([["secret", shown]]);
  });

  it.each([
    "A senha é obrigatória",
    "The password is 8 characters long",
    "Senha - obrigatória",
    "## Senha\n\nPeça ao time quando alguém precisar trocar a dela.",
    "## Senha\n\n## Outros",
    "## Reset the password\n\nOpen the settings",
    "| Campo | Senha |\n| --- | --- |\n| Regra | obrigatória |",
    "| password | string | required |",
    "| Chave | Valor |\n| --- | --- |\n| cor | azul |",
    "| Senha | Validade |\n| --- | --- |",
    "pass: true",
    "Don't pass the ball to a colleague: answer",
    "Pin the message at the top: it helps",
    "First-pass: read it all",
    "- Senha\n- Tucano azul",
    "Senha\n\nTucano2024",
  ])("says nothing of %j", (text) => {
    expect(kinds(text)).toStrictEqual([]);
  });

  it.each([
    ["pass: tucano azul / PIN: 4821", "pass: ••••"],
    ["Wi-Fi: senha - tucano azul. PIN: 4821", "Wi-Fi: senha - ••••"],
    ["A senha é tucano, e o PIN é 4821", "A senha é ••••"],
    ["Use a senha tucano azul no site e o PIN é 4821", "Use a senha ••••"],
    ["A senha é tucano azul, chave sk_live_a1B2c3D4e5F6", "A senha é ••••"],
    ["sk_live_a1B2c3D4e5F6, e a senha é tucano", "••••, e a senha é ••••"],
    [
      "| Loja | Senha | PIN |\n| --- | --- | --- |\n| Centro | tucano azul bem forte mesmo | 4821 |",
      "| Centro | •••• | •••• |",
    ],
    [
      "| Loja | Senha |\n| --- | --- |\n| PIN: 4821 | tucano azul bem forte mesmo |",
      "| PIN: ••••",
    ],
    [
      "| Senha | tucano azul bem forte mesmo | PIN | 4821 |",
      "| Senha | •••• | PIN | •••• |",
    ],
    ["| Senha | senha123 | PIN | 4821 |", "| Senha | •••• | PIN | •••• |"],
    // Below the line that announces another, or before its label.
    ["senha tucano azul PIN:\n4821", "senha ••••"],
    // What a label opens is no more than names, and ends at the next label.
    ["senha do banco - tucano azul / a senha é x9z8", "senha ••••"],
    ["senha do banco tucano azul | PIN: 4821", "senha ••••"],
    ["senha do banco tucano azul\nPIN é 4821", "senha ••••"],
  ])("cuts %j at the first label, once it holds a password", (text, shown) => {
    expect(kinds(text)).toStrictEqual([["secret", shown]]);
  });

  it("still finds the address and the person of a line cut at a word like password", () => {
    expect(
      kinds("Peça a senha ao Caio em https://example.com/ajuda, PIN: 4821", [
        "Caio Lima",
      ])
    ).toStrictEqual([
      ["secret", "Peça a senha ••••"],
      ["link", "https://example.com/ajuda,"],
      ["person", "Caio"],
    ]);
  });

  it.each([
    ["| Token: | Password: tucano@example.com |", "| Token: ••••"],
    ["Password: - Token: tucano@example.com", "Password: ••••"],
    ["Senha: | PIN: tucano@example.com", "Senha: ••••"],
    ["Token: → **Senha:** https://example.com/join/tucano", "Token: ••••"],
  ])(
    "takes no label for the password of the one before it, in %j",
    (text, shown) => {
      expect(kinds(text)).toStrictEqual([["secret", shown]]);
    }
  );

  it.each([
    ["Senha:\ntucano2024 PIN:\n4821", ["Senha: ••••", "PIN: ••••"]],
    ["Senha:\ntucano azul pass:\nipê 42", ["Senha: ••••", "pass: ••••"]],
    ["Senha:\n- 4821 PIN:\n912345678", ["Senha: ••••", "PIN: ••••"]],
    ["Senha:\nCaio Token:\nipê", ["Senha: ••••", "Token: ••••"]],
    ["## Senha\ntucano azul PIN:\n4821", ["## Senha ••••", "PIN: ••••"]],
    ["Senha\ntucano azul PIN:\n4821", ["PIN: ••••"]],
    ["PIN: 4821, Senha:\ntucano@example.com", ["PIN: ••••", "Senha: ••••"]],
    ["Senha:\nA senha do cofre:\nipê", ["A senha do cofre: ••••"]],
    // What starts like a label may be the password, and so may all of the line.
    ["Senha:\nsenha123, PIN:\n4821", ["Senha: ••••", "PIN: ••••"]],
    ["Senha:\nsenha123", ["Senha: ••••"]],
    ["Password:\n- secret", ["Password: ••••"]],
    ["Senha do banco:\ntoken", ["Senha do banco: ••••"]],
    ["Senha:\nchave de ouro", ["Senha: ••••"]],
    ["## Senha\nsenha123", ["## Senha ••••"]],
  ])(
    "shows none of the password below in %j, though its line announces another",
    (text, shown) => {
      expect(kinds(text, ["Caio Lima"])).toStrictEqual(
        shown.map((line) => ["secret", line])
      );
    }
  );

  it.each([
    ["Chave", "Senha:", "tucano azul", "| Senha: ••••"],
    ["Chave", "Senha do WiFi:", "tucano2024", "| Senha do WiFi: ••••"],
    ["Clave", "**Contraseña:**", "tucano azul", "| **Contraseña:** ••••"],
    ["Token", "Senha da loja: Centro", "tucano", "| Senha da loja: ••••"],
    ["Token", "a senha é:", "tucano@example.com", "| a senha é: ••••"],
    ["Senha", "tucano azul, PIN: 4821", "ipê", "| •••• PIN: ••••"],
    // With other words before the sign.
    ["Chave", "Senha Wi-Fi:", "tucano2024", "| Senha ••••"],
    ["Token", "Senha Wi-Fi:", "tucano azul", "| Senha ••••"],
    ["Chave", "Senha atual:", "tucano azul", "| Senha ••••"],
    ["Token", "Senha atual:", "tucano@example.com", "| Senha ••••"],
    ["Chave", "Password current:", "tucano2024", "| Password ••••"],
    ["Token", "Password current:", "tucano azul", "| Password ••••"],
  ])("reads the label in a cell under %s: %s", (title, cell, beside, shown) => {
    expect(
      kinds(`| ${title} | Valor |\n| --- | --- |\n| ${cell} | ${beside} |`)
    ).toStrictEqual([["secret", shown]]);
  });

  it.each([
    ["Wi-Fi, rede loja, Senha:\ntucano azul e o PIN é 4821", "Senha: ••••"],
    ["Para o time da loja, a senha\n- tucano azul, PIN: 4821", "senha ••••"],
    ["PIN (loja):\n- tucano azul PIN: 4821", "PIN (loja): ••••"],
  ])(
    "takes %j for a password announced, since the line below holds one",
    (text, shown) => {
      expect(kinds(text)).toStrictEqual([["secret", shown]]);
    }
  );

  it.each([
    ["Senha Wi-Fi", "tucano2024"],
    ["Senha (atual)", "11912345678"],
    ["Password current", "tucano@example.com"],
    ["Usuário/Senha", "bia 11912345678"],
    ["Usuário / Senha", "bia/tucano2024"],
    ["Login e senha", "bia tucano2024"],
  ])(
    "finds the password in the column under %s, by itself too",
    (title, value) => {
      const table = (last: string): string =>
        `| Rede | ${title} | ${last} |\n| --- | --- | --- |\n| Loja | ${value} | 4821 |`;
      expect(kinds(table("PIN"))).toStrictEqual([
        ["secret", "| Loja | •••• | •••• |"],
      ]);
      expect(kinds(table("Andar"))).toStrictEqual([
        ["secret", "| Loja | •••• | 4821 |"],
      ]);
      expect(kinds(`| ${title} | ${value} | PIN | 4821 |`)).toStrictEqual([
        ["secret", expect.not.stringContaining("tucano")],
      ]);
    }
  );

  it.each([
    ["| Usuário/Senha | bia | tucano9 |", "| Usuário/Senha | •••• | •••• |"],
    ["| Login/Senha | a+b@ex.com | tucano9 |", "| Login/Senha | •••• | •••• |"],
    ["| Login/Senha | loja 2 | tucano9 |", "| Login/Senha | •••• | •••• |"],
    ["| Login/Senha: | bia | tucano@example.com |", "| Login/Senha: ••••"],
    [
      "| Login e senha | bia@example.com | 11912345678 | Loja | Centro |",
      "| Login e senha | •••• | •••• | Loja | Centro |",
    ],
    [
      "| Rede/Usuário/Senha | Centro | bia | 11912345678 |",
      "| Rede/Usuário/Senha | •••• | •••• | •••• |",
    ],
    [
      "| Usuário/Senha | bia | 11912345678 |\n|---|---|---|",
      "| Usuário/Senha | •••• | •••• |",
    ],
    [
      "| Usuário/Senha | |\n|---|---|\n| bia | tucano@example.com |",
      "| •••• | •••• |",
    ],
    [
      "| Usuário/Senha | Loja |\n|---|---|\n| bia | tucano9 |",
      "| •••• | •••• |",
    ],
    [
      "| Usuário/Senha | Loja |\n|---|---|\n| bia | tucano |",
      "| •••• | •••• |",
    ],
  ])(
    "finds both values of a label of two, each in its cell: %j",
    (text, shown) => {
      expect(kinds(text)).toStrictEqual([["secret", shown]]);
    }
  );

  it.each([
    ["Usuário/Senha Wi-Fi", [["secret", "| Loja | •••• |"]]],
    ["Senha Wi-Fi", []],
  ])("takes plain words under %s for what it names", (title, found) => {
    expect(
      kinds(`| Rede | ${title} |\n|---|---|\n| Loja | bia tucano |`)
    ).toStrictEqual(found);
  });

  it("keeps what comes after a cell with both values, and under its own title", () => {
    expect(
      kinds("| Usuário/Senha | bia / tucano9 | 11987654321 |")
    ).toStrictEqual([
      ["secret", "| Usuário/Senha | •••• | 11987654321 |"],
      ["number", "11987654321"],
    ]);
    expect(
      kinds("| Usuário/Senha | bia | Fone: | 11987654321 |")
    ).toStrictEqual([["secret", "| Usuário/Senha ••••"]]);
    expect(kinds("| Usuário/Senha | bia | Rede: 2 | tucano9 |")).toStrictEqual([
      ["secret", "| Usuário/Senha ••••"],
    ]);
    expect(kinds("| Usuário/Senha | | Loja 2 | Centro |")).toStrictEqual([]);
    expect(
      kinds("| Usuário/Senha | bia | PIN 4821. | tucano azul |")
    ).toStrictEqual([["secret", "| Usuário/Senha | •••• | PIN ••••"]]);
    expect(kinds("| Usuário/Senha | bia | PIN_atual | x9 |")).toStrictEqual([
      ["secret", "| Usuário/Senha | •••• | PIN_atual | •••• |"],
    ]);
    expect(
      kinds("| Usuário/Senha | bia | Senha Wi-Fi | tucano9 |")
    ).toStrictEqual([["secret", "| Usuário/Senha | •••• | Senha ••••"]]);
    expect(
      kinds("| Usuário/Senha | Fone |\n|---|---|\n| bia | 11987654321 |")
    ).toStrictEqual([
      ["secret", "| •••• | 11987654321 |"],
      ["number", "11987654321"],
    ]);
    expect(
      kinds("| Usuário/Senha | Loja |\n|---|---|\n| não tem | Centro |")
    ).toStrictEqual([]);
    for (const [title, value] of [
      ["Telefone", "11987654321"],
      ["Loja", "Centro"],
    ]) {
      expect(
        kinds(
          `| Usuário/Senha | ${title} |\n|---|---|\n| bia/x9 | ${value} |\n| bia | ${value} |`
        ).slice(0, 1)
      ).toStrictEqual([["secret", `| •••• | ${value} |`]]);
    }
    expect(
      kinds("| Usuário/Senha | Loja | WhatsApp |\n|---|---|---|")
    ).toStrictEqual([]);
  });

  it.each([
    ["Chave primária", "id_1"],
    ["Token budget", "4000"],
    ["Senha Wi-Fi", "ver o cofre"],
  ])("warns of no cell under %s that says %s", (title, value) => {
    expect(
      kinds(`| Rede | ${title} |\n| --- | --- |\n| Loja | ${value} |`)
    ).toStrictEqual([]);
  });

  it.each([
    ["| Loja | Senha |\n| - | - |\n| Centro | tuc|ano2024 |"],
    ["| Loja | Senha |\n| - | - |\n| Centro | tucano | 11912345678 |"],
    ["|Senha|Loja|\n|-|-|\n|tuc|ano|azul9|Centro|"],
    ["| Senha | tuc|ano2024 |"],
    ["| Senha | tuc|ano|11912345678 | Loja | Centro |"],
    ["| Loja | Senha |\n| - | - |\n| Centro | tucano azul bem forte mesmo |"],
  ])("shows no part of the password in the cells of %j", (text) => {
    const found = kinds(text);
    expect(found).toHaveLength(1);
    expect(found[0]?.[0]).toBe("secret");
    expect(found[0]?.[1]).not.toMatch(/tuc|ano|azul|\d/u);
  });

  it("shows a password with signs of a cell in it as one", () => {
    expect(kinds("| Senha | tuc|ano|azul9 | Loja | Centro |")).toStrictEqual([
      ["secret", "| Senha | •••• | Loja | Centro |"],
    ]);
  });

  it("takes no label for the rest of a password, in a row with more cells", () => {
    expect(
      kinds(
        "| Chave | Valor |\n| --- | --- |\n| x | **Senha** - | tucano azul |"
      )
    ).toStrictEqual([]);
  });

  it.each([
    [
      "> | Loja | Senha |\n> | --- | --- |\n> | Centro | 11912345678 |",
      "> | Centro | •••• |",
    ],
    [">Loja | Senha\n>--- | ---\n>Centro | tucano", ">Centro | ••••"],
    [
      "> > | Loja | Senha |\n> > | --- | --- |\n> > | Centro | tucano@example.com |",
      "> > | Centro | •••• |",
    ],
  ])("reads the table in the quotation %j", (text, shown) => {
    expect(kinds(text)).toStrictEqual([["secret", shown]]);
  });

  it("warns of a few words beside a label in the first row of a quotation", () => {
    expect(
      kinds("> | Senha | tucano azul |\n> |---|---|\n> | tucano9 | Centro |")
    ).toStrictEqual([
      ["secret", "> | Senha | •••• |"],
      ["secret", "> | •••• | Centro |"],
    ]);
  });

  it.each(["", "> "])(
    "finds the password in the first row of a table after %j",
    (sign) => {
      for (const value of [
        "tucano@example.com",
        "11912345678",
        "https://example.com/join/tucano",
        "ab tucano@example.com",
        "tucano, 11912345678",
        "ver https://example.com/tucano",
        "loja tucanoAzul",
      ]) {
        expect(
          kinds(
            `${sign}| Senha | ${value} |\n${sign}|---|---|\n${sign}| Rede | x |`
          )
        ).toStrictEqual([
          ["secret", `${sign}| Senha | •••• |`],
          ["secret", `${sign}| •••• | x |`],
        ]);
      }
    }
  );

  it("masks all that a first row with a password may hold", () => {
    expect(
      kinds("| PIN | 4821 | PIN_atual | tucano |\n|---|---|---|---|")
    ).toStrictEqual([["secret", "| PIN | •••• | PIN_atual | •••• |"]]);
    expect(kinds("| Senha | Loja 2 | Rede |\n|---|---|---|")).toStrictEqual([]);
  });

  it.each([
    ["| Senha | a1|tucano9 |\n|---|---|", "| Senha | •••• | •••• |"],
    [
      "| Senha | a1|tucano | Loja |\n|---|---|---|",
      "| Senha | •••• | •••• | Loja |",
    ],
    ["> Senha|a|tucano|PIN|x9\n> -|-|-|-", "> Senha| •••• | •••• |PIN| ••••"],
  ])("shows no part of the password in the first row %j", (text, shown) => {
    expect(kinds(text)).toStrictEqual([["secret", shown]]);
  });

  it("takes no line out of a quotation for the title of the table in it", () => {
    expect(kinds("| Senha | tucano azul claro |\n> |---|---|")).toStrictEqual([
      ["secret", "| Senha | •••• |"],
    ]);
  });

  it.each([
    ["Senha:", "| 11987654321 | x |", "| •••• | x |"],
    ["**Senha:**", "| tucano@example.com | x |", "| •••• | x |"],
    ["Password:", "| 11987654321 | x |", "| •••• | x |"],
    ["Usuário/Senha:", "| bia | 11987654321 |", "| •••• | •••• |"],
  ])("reads the title %s of a column, with its sign", (title, row, shown) => {
    const last = title.includes("/") ? "" : "Loja";
    expect(
      kinds(`| ${title} | ${last} |\n| --- | --- |\n${row}`)
    ).toStrictEqual([
      ["secret", expect.stringMatching(/Senha:|Password:/u)],
      ["secret", shown],
    ]);
  });

  it("still counts the title before one with a sign, in a row with more cells", () => {
    expect(
      kinds("| Senha | Token: |\n|---|---|\n| não tem | tucano | azul |")
    ).toStrictEqual([
      ["secret", "| Senha ••••"],
      ["secret", "| •••• | •••• | •••• |"],
    ]);
  });

  it.each([
    "|Senha|Token::|\n|-|-|\n|a tucano|11912345678 |",
    "|Senha|Dica de senha:|\n|-|-|\n|a tucano|azul claro |",
  ])("still takes a cell glued to the one before for its rest: %j", (text) => {
    expect(kinds(text).filter(([kind]) => kind !== "secret")).toStrictEqual([]);
    expect(kinds(text)).toHaveLength(2);
  });

  it("knows a title with its sign written twice", () => {
    expect(
      kinds("| Token:: | Senha:: |\n|-|-|\n| abacate | tucano |")
    ).toContainEqual(["secret", "| •••• | •••• |"]);
  });

  it("does not take the next cell for the rest of an open quote", () => {
    expect(kinds("| senha: 'ab | bia@example.com |")).toStrictEqual([
      ["secret", "| senha: ••••"],
      ["email", "bia@example.com"],
    ]);
  });

  it("knows titles in bold with a sign, side by side", () => {
    expect(
      kinds("| **Token:** | **Senha:** |\n|---|---|\n| abc123x | tucano9 |")
    ).toStrictEqual([
      ["secret", "| **Token:** ••••"],
      ["secret", "| •••• | •••• |"],
    ]);
    expect(
      kinds(
        "| **Usuário** | **Senha:** | **Fone** |\n|---|---|---|\n| bia | tucano@example.com | 11 91234-5678 |"
      )
    ).toStrictEqual([
      ["secret", "| **Usuário** | **Senha:** ••••"],
      ["secret", "| bia | •••• | 11 91234-5678 |"],
      ["number", "11 91234-5678"],
    ]);
  });

  it("does not close a quote with nothing in it", () => {
    expect(kinds("qual o pin: “")).toStrictEqual([]);
  });

  it.each([
    ['pass: ab cd - "ef ', "pass: ••••"],
    ['O PIN: azul claro é "ab ', "O PIN: ••••"],
    [
      "PIN_atual: 'tuc\"tucano,; PIN: at least 12 characters ",
      "PIN_atual: 'tuc\"tucano,; PIN: ••••",
    ],
  ])("closes a quote before the spaces at the end: %j", (text, shown) => {
    expect(kinds(text)).toStrictEqual([["secret", shown]]);
  });

  it("knows the titles after one in English with a sign", () => {
    expect(
      kinds("| Token: | PIN |\n|---|---|\n| não tem | tucano@example.com |")
    ).toStrictEqual([
      ["secret", "| Token: ••••"],
      ["secret", "| •••• | •••• |"],
    ]);
  });

  it("keeps announcing after a quote that nobody closes", () => {
    expect(kinds("Token: “x9. Senha:\ntucano@example.com")).toStrictEqual([
      ["secret", "Token: ••••"],
      ["secret", "Senha: ••••"],
    ]);
    expect(
      kinds('Loja: "Centro, a senha\ntucano azul, PIN: 4821')
    ).toStrictEqual([["secret", "senha ••••"]]);
  });

  it("shows no cell under a title that names a password in other words", () => {
    expect(
      kinds("| Senha, se houver: | PIN: |\n|---|---|\n| tucano | 4821 |")
    ).toStrictEqual([
      ["secret", "| Senha ••••"],
      ["secret", "| •••• | •••• |"],
    ]);
  });

  it("takes no label with its password beside it for a title", () => {
    expect(
      kinds("| Senha: | tucano9 |\n| --- | --- |\n| Loja 2 | 11987654321 |")
    ).toStrictEqual([
      ["secret", "| Senha: ••••"],
      ["number", "11987654321"],
    ]);
  });

  it.each([
    ['senha: "ab tucano@example.com', "senha: ••••"],
    ["Senha do cofre = 'ab, tucano@example.com", "Senha do cofre = ••••"],
    ["A senha é “ab. Tucano 11987654321", "A senha é ••••"],
    ["Senha - ‘ab9 tucano@example.com", "Senha - ••••"],
    ["Senha: 👉 «ab tucano@example.com", "Senha: ••••"],
    ["password: `ab, tucano@example.com", "password: ••••"],
    ["password: “ab, tucano@example.com”", "password: ••••"],
    ['Senha:\n- "ab tucano@example.com', "Senha: ••••"],
    ['senha: "ab d’água tucano@example.com', "senha: ••••"],
  ])("takes all of the line for the password in %j", (text, shown) => {
    expect(kinds(text)).toStrictEqual([["secret", shown]]);
  });

  it.each([
    'senha: "tucano9" ou fale com vendas@example.com',
    'senha: “tucano9" ou fale com vendas@example.com',
    "senha: d'água, fale com vendas@example.com",
    "Abra '/entrar?senha=' e fale com vendas@example.com",
  ])("still finds the address after the quotes in %j", (text) => {
    expect(kinds(text)).toContainEqual(["email", "vendas@example.com"]);
  });

  it.each([
    ["senha: |\n  11912345678", "senha: ••••"],
    ["senha: >\n  tucano@example.com", "senha: ••••"],
    ["senha: |\n11912345678", "senha: ••••"],
    ["password: >-\n  um 11912345678\n  dois 11987654321", "password: ••••"],
    ["- senha: |2+ # a do cofre\n    Caio\n\n    11912345678", "- senha: ••••"],
    ['- "senha": |\n    11912345678', '- "senha": ••••'],
    ["DB_PASS: |\n  tucano azul bem forte\n  Caio", "DB_PASS: ••••"],
    ["password: |\n  tucano, PIN: 4821\n  11912345678", "password: ••••"],
    ["senha: !!str |\n  tucano@example.com", "senha: ••••"],
    ["senha: &a !!str >-\n  tucano@example.com", "senha: ••••"],
    ["- name: DB_PASS\n  value: |\n    tucano@example.com", "DB_PASS: ••••"],
  ])("shows none of the block of YAML in %j", (text, shown) => {
    expect(kinds(text, ["Caio Lima"])).toStrictEqual([["secret", shown]]);
  });

  it.each([
    ["- name: DB_PASS\n  value: tucano@example.com", "DB_PASS: ••••"],
    ["name: DB_PASS\nvalue: |\n  11912345678", "DB_PASS: ••••"],
    ["name: DB_PASS\nvalue: 11912345678", "DB_PASS: ••••"],
    [
      '{\n  "name": "DB_PASS",\n  "value": "ab tucano@example.com"\n}',
      '"DB_PASS": ••••',
    ],
  ])("reads the name of the value in %j", (text, shown) => {
    expect(kinds(text)).toStrictEqual([["secret", shown]]);
  });

  it("still finds the value of what is no password", () => {
    expect(kinds("- name: MAIL_TO\n  value: vendas@example.com")).toStrictEqual(
      [["email", "vendas@example.com"]]
    );
    expect(
      kinds("- name: HOOK\n  value: https://hooks.slack.com/services/T0/x9")
    ).toContainEqual(["secret", "value: https://hooks.slack.com/••••"]);
  });

  it("still finds what comes after a block of YAML", () => {
    expect(
      kinds(
        "- senha: |\n    tucano\n    11912345678\n  email: vendas@example.com\nfone: 11987654321"
      )
    ).toStrictEqual([
      ["secret", "- senha: ••••"],
      ["email", "vendas@example.com"],
      ["number", "11987654321"],
    ]);
  });

  it.each([
    ["Senhas:\n- Wi-Fi: tucano\n- Portão: 11912345678", "Senhas: ••••"],
    ["Senhas:\n- 11912345678\n- 11987654321", "Senhas: ••••"],
    [
      "As senhas:\n1. Wi-Fi: tucano. Portão: 11912345678\n2) Loja - Caio",
      "As senhas: ••••",
    ],
    [
      "**Passwords:**\n\n* Wi-Fi: blue\n\n* Gate: vendas@example.com",
      "**Passwords:** ••••",
    ],
    ["> Senhas:\n> - Wi-Fi: tucano\n> - Portão: 11912345678", "> Senhas: ••••"],
    ["senhas:\n  wifi: tucano\n  portao: 11912345678", "senhas: ••••"],
    [
      "- Senhas da loja:\n  - Sala do fundo da loja 11912345678\n  - Cofre\n    - Caio 2024",
      "- Senhas da loja: ••••",
    ],
    ["## Senhas\n\n- Wi-Fi: x9\n- **Portão:** 11912345678", "## Senhas ••••"],
    [
      "Senhas:\n- name: DB_PASS\n  value: x9\n- Portão: 11912345678",
      "Senhas: ••••",
    ],
    [
      "Senhas:\n- [ ] Wi-Fi: x9\n- [x] https://example.com/join/tucano",
      "Senhas: ••••",
    ],
    ["Senhas\n- Portão: 11912345678", "Senhas ••••"],
    ["Senhas:\r\n• Wi-Fi: x9\r\n• Portão: 11912345678", "Senhas: ••••"],
    ["Senhas:\n– Wi-Fi: x9\n– Portão: 11912345678", "Senhas: ••••"],
    ["Senhas:\na) Wi-Fi: x9\n\nb) Portão: 11912345678", "Senhas: ••••"],
  ])("shows none of the passwords in the list %j", (text, shown) => {
    expect(kinds(text, ["Caio Lima"])).toStrictEqual([["secret", shown]]);
  });

  it.each([
    ["PINs: 4821", "PINs: ••••"],
    ["os PINS: 4821", "os PINS: ••••"],
    ["PINs do cofre (loja 2): 4821, 9921", "PINs do cofre (loja 2): ••••"],
    ["PINs:\n- 4821\n- 11912345678", "PINs: ••••"],
    ["PINs:\n- a confirmar\n- Cofre: 11912345678", "PINs: ••••"],
    ["PINs:\n\nCofre: 4821\nPortão: 11912345678", "PINs: ••••"],
    ["## PINs\n- 4821\n- 11912345678", "## PINs ••••"],
    ["## Senhas e PINs\n- 11912345678", "## Senhas ••••"],
    ["Tokens e PINs:\n- 4821", "Tokens ••••"],
    ["| PINs | 4821 |", "| PINs | •••• |"],
    ["| PINs | Loja |\n|---|---|\n| 4821 | Centro |", "| •••• | Centro |"],
    ["| Senha | PINs |\n|---|---|\n| tucano9 | 4821 |", "| •••• | •••• |"],
    ["| Senha | PINs_loja |\n|---|---|\n| tucano9 | 4821 |", "| •••• | •••• |"],
  ])("hides the codes after more than one PIN, in %j", (text, shown) => {
    expect(kinds(text)).toStrictEqual([["secret", shown]]);
  });

  it.each([
    "pins: 13",
    "The board has 40 pins: 5V, GND and GPIO4",
    "Pins:\n- GPIO4\n- GPIO17\n\nMade in 2024",
    "The board has 40 pins: 5V and GND\n- made in 2024",
    "| Pins | Function |\n|---|---|\n| 1-4 | 5V |",
    "const pins: Record<string, string> = {}",
    "pins:\n  react: 19.0.1",
    "It pins the version: 1.2.3",
    "Since 2024, chat pins: 3 at most",
  ])("takes no pins of a board or a package for codes, in %j", (text) => {
    expect(kinds(text)).toStrictEqual([]);
  });

  it("shows the pins of a line as they were written", () => {
    expect(kinds("40 pins, 8 PINS, senha: tucano")).toStrictEqual([
      ["secret", "40 pins, 8 PINS, senha: ••••"],
    ]);
    for (const link of [
      "https://example.com/pins",
      "https://pinj.example.com",
    ]) {
      expect(kinds(`40 pins, ${link}`)).toStrictEqual([["link", link]]);
    }
    expect(kinds("Fale com Pins.", ["Pins"])).toStrictEqual([
      ["person", "Pins"],
    ]);
  });

  it("still hides a password that has the word in it", () => {
    for (const text of [
      "Senha - PINs do cofre 11912345678",
      "| Senha | Loja e PINs 11912345678 |",
      "| Senha |\n|---|\n| azul e PINs da loja 11912345678 |",
      "Pins, senha:\n- tucano\n- vendas@example.com",
      "Senha dos PINs:\n- tucano\n- 11912345678",
      "## Senha dos PINs\n- Cofre: 11912345678",
      "**Password for the PINs**\n- Safe: 4821",
    ]) {
      expect(kinds(text)).toStrictEqual([
        ["secret", expect.stringMatching(/^[^\d]*••••(?: \|)?$/u)],
      ]);
    }
  });

  it.each([
    ["Senha:\n- 11987654321\n- tucano@example.com", "Senha: ••••"],
    ["Credenciais:\n- bia\n\n- 11 91234-5678", "Credenciais: ••••"],
    [
      "> A senha do cofre (loja 2):\n> 1. ipê\n> 2. tucano@example.com",
      "> A senha do cofre (loja 2): ••••",
    ],
  ])(
    "shows none of the values in the list under one name: %j",
    (text, shown) => {
      expect(kinds(text)).toStrictEqual([["secret", shown]]);
    }
  );

  it.each([
    "Senha:\n- tucano9\n- Dúvidas: vendas@example.com",
    "Senha:\n- tucano9\n- Fale com a loja\n- vendas@example.com",
    "Senha:\n- mínimo 8 letras\n- vendas@example.com",
    "Senha:\n- obrigatória\n- vendas@example.com",
    "Credenciais:\n- tucano9\n- Contato\n- vendas@example.com",
    "Credenciais:\n- tucano9\nvendas@example.com",
    "Senha:\n  tucano9\n  vendas@example.com",
  ])("still finds the address in the list under one name %j", (text) => {
    expect(kinds(text)).toStrictEqual([
      ["secret", expect.stringMatching(/^(?:Senha|Credenciais): ••••$/u)],
      ["email", "vendas@example.com"],
    ]);
  });

  it("still finds the links in the list under one name", () => {
    expect(
      kinds("Senha:\n- tucano9\n- https://example.com/ajuda")
    ).toStrictEqual([
      ["secret", "Senha: ••••"],
      ["link", "https://example.com/ajuda"],
    ]);
  });

  it.each([
    ["Senhas:\nWi-Fi: 11987654321\nPortão: tucano@example.com", "Senhas: ••••"],
    [
      "Senhas:\n\nWi-Fi: tucano azul\nCofre da loja - x9\nPortão = tucano@example.com",
      "Senhas: ••••",
    ],
    ["> Passwords:\n> Gate: 11 91234-5678\n> Shop: Caio", "> Passwords: ••••"],
    ['Senhas:\nWi-Fi: x9\nPortão: "ab tucano@example.com"', "Senhas: ••••"],
  ])("shows none of the passwords in the lines under %j", (text, shown) => {
    expect(kinds(text, ["Caio Lima"])).toStrictEqual([["secret", shown]]);
  });

  it.each([
    "Senhas:\nWi-Fi: x9\nDúvidas: vendas@example.com",
    "Senhas:\nWi-Fi: x9\nE-mail da loja: vendas@example.com",
    "Senhas:\nWi-Fi: x9\nPortão: fale com vendas@example.com",
    "Senhas:\nWi-Fi: x9\nFale com a loja\nCentro: vendas@example.com",
    "Senhas:\nWi-Fi: x9\n\nCentro: vendas@example.com",
    "Senhas:\nWi-Fi: x9\n\n- Centro: vendas@example.com",
    "Senhas:\nWi-Fi: x9\nVendas: vendas@example.com",
    "Senhas:\n- Wi-Fi: x9\nCentro: vendas@example.com",
    "## Senhas\nWi-Fi: x9\nCentro: vendas@example.com",
  ])("still finds the address in the lines under %j", (text) => {
    expect(kinds(text)).toStrictEqual([
      ["secret", expect.stringMatching(/^(?:## )?Senhas:? ••••$/u)],
      ["email", "vendas@example.com"],
    ]);
  });

  it("takes an item with a number for a password, even in a sentence", () => {
    for (const item of [
      "Sala do fundo da loja nova 11987654321",
      "Se travar a porta da loja, ligue 11 91234-5678",
    ]) {
      expect(kinds(`Senhas:\n- Wi-Fi: x9\n- ${item}`)).toStrictEqual([
        ["secret", "Senhas: ••••"],
      ]);
    }
  });

  it("keeps the label of an item, and goes on to the next ones", () => {
    expect(
      kinds(
        "Senhas:\n- Senha do Wi-Fi:\n  tucano\n- PIN do cofre: 4821\n- Portão: 11912345678"
      )
    ).toStrictEqual([
      ["secret", "- Senha do Wi-Fi: ••••"],
      ["secret", "- PIN do cofre: ••••"],
      ["secret", "Senhas: ••••"],
    ]);
  });

  it("goes on with a list after a block in one of its items", () => {
    for (const block of ["|", "&a |", "!!str >-"]) {
      expect(
        kinds(
          `Senhas:\n- senha: ${block}\n    a9b\n\n- tucano@example.com\nvendas@example.com`
        )
      ).toStrictEqual([
        ["secret", "- senha: ••••"],
        ["secret", "Senhas: ••••"],
        ["email", "vendas@example.com"],
      ]);
    }
  });

  it("ends the lines with no mark at a block in one of them", () => {
    expect(
      kinds("Senhas:\nsenha: &a |\n  a9b\nCentro: vendas@example.com")
    ).toContainEqual(["email", "vendas@example.com"]);
  });

  it("ends a list of passwords where the list ends", () => {
    expect(
      kinds(
        "- Senhas:\n  - Wi-Fi: tucano\n  - Portão: ipê\n- Contato: vendas@example.com"
      )
    ).toStrictEqual([
      ["secret", "- Senhas: ••••"],
      ["email", "vendas@example.com"],
    ]);
    expect(
      kinds("Senhas:\n- Wi-Fi: tucano\n\nLigue para 11987654321")
    ).toStrictEqual([
      ["secret", "Senhas: ••••"],
      ["number", "11987654321"],
    ]);
  });

  it("still finds the address that an item sends to", () => {
    expect(
      kinds("Senhas:\n- Wi-Fi: x9\n- Peça a vendas@example.com")
    ).toStrictEqual([
      ["secret", "Senhas: ••••"],
      ["email", "vendas@example.com"],
    ]);
  });

  it("takes no advice about passwords for a list of them", () => {
    const people = ["Caio Lima"];
    for (const text of [
      "## Senhas\n\n- Nunca peça a senha de alguém numa conversa aberta\n- Dúvidas: fale com Caio",
      "How to reset the passwords of a store:\n- Go to its page\n- Ask Caio",
    ]) {
      expect(kinds(text, people)).toStrictEqual([["person", "Caio"]]);
    }
    expect(
      kinds("Senhas e contatos:\n- Wi-Fi: x9\n- Portaria: Caio", people)
    ).toStrictEqual([
      ["secret", "Senhas ••••"],
      ["person", "Caio"],
    ]);
  });

  it.each([
    ['senha: "ab tucano@example.com"', "senha: ••••"],
    ["senha: 'ab. 11912345678'", "senha: ••••"],
    ["senha: `ab tucano@example.com`", "senha: ••••"],
    ["senha: **ab tucano@example.com**", "senha: ••••"],
    ["Password: “ab tucano@example.com”", "Password: ••••"],
    ["DB_PASSWORD=`ab https://example.com/tucano`", "DB_PASSWORD=••••"],
    ["A senha é «ab tucano@example.com»", "A senha é ••••"],
    ['Senha:\n"ab tucano@example.com"', "Senha: ••••"],
  ])("masks all that the quotes hold in %j", (text, shown) => {
    expect(kinds(text)).toStrictEqual([["secret", shown]]);
    expect(kinds(`${text} ou vendas@example.com`)).toStrictEqual([
      ["secret", expect.not.stringContaining("tucano")],
      ["email", "vendas@example.com"],
    ]);
  });

  it.each([
    ["## Token\ntucano, PIN: 7391", "## Token ••••"],
    ["## Nova senha\ntucano, PIN: 7391", "## Nova senha ••••"],
    ["DB_PASS:\ntucano, PIN: 7391", "DB_PASS: ••••"],
    [
      "Para entrar no sistema da loja, a senha é (loja):\ntucano, PIN: 7391",
      "senha ••••",
    ],
  ])(
    "takes the line below %j for what it announced, once it holds a password",
    (text, shown) => {
      expect(kinds(text)).toStrictEqual([["secret", shown]]);
    }
  );

  it.each([
    ["Passcode: tucano azul", "Passcode: ••••"],
    ["Passwort: 11912345678", "Passwort: ••••"],
    ["Mot de passe : tucano azul", "Mot de passe : ••••"],
    ["Passcode: tucano, PIN: 4821", "Passcode: ••••"],
    ["Código: tucano, PIN: 4821", "Código: ••••"],
    ["Código de acesso: tucano / PIN: 4821", "Código de acesso: ••••"],
    ["Code: blue bird, password: x9", "Code: ••••"],
    ["| PIN_atual | azul | PIN | 4821 |", "| PIN_atual | •••• | PIN | •••• |"],
    [
      "| Item | DB_PASS_atual | PIN |\n| - | - | - |\n| Loja | tucano | 4821 |",
      "| Loja | •••• | •••• |",
    ],
  ])("knows the name that a password goes by in %j", (text, shown) => {
    expect(kinds(text)).toStrictEqual([["secret", shown]]);
  });

  it.each(["Código do produto: 1234", "| pass_rate | 80 |"])(
    "says nothing of %j, which names no password by itself",
    (text) => {
      expect(kinds(text)).toStrictEqual([]);
    }
  );

  it("keeps the place of a password announced by what may be none", () => {
    const { findings } = findingsIn(
      [
        {
          text: `${rows("Token", 12)}\n\n## Token\ntucano, PIN: 7391\n\n${listed(50, mail).join("\n")}`,
          where: "Faro",
        },
      ],
      []
    );
    expect(findings.map(({ text }) => text)).toContain("## Token ••••");
  });

  it("shows the passwords with a sure label before what may be none", () => {
    expect(
      kinds(
        "token - a1b2c3\n| Chave | c3d4e5 |\nSenha: tucano\nPIN: 4821\nana@example.com"
      )
    ).toStrictEqual([
      ["secret", "Senha: ••••"],
      ["secret", "PIN: ••••"],
      ["secret", "token - ••••"],
      ["secret", "| Chave | •••• |"],
      ["email", "ana@example.com"],
    ]);
  });

  it.each([
    "O token é OAuth2",
    "O token é OAuth2 do Google.",
    "- A **Senha** - mínimo 8 caracteres",
    "Senha - mínimo 8 caracteres",
    "Password - at least 12 characters.\n\nAsk for a new one every other month.",
    "Pass: 80% ou mais",
  ])("takes no rule for a password, in %j", (text) => {
    expect(kinds(text)).toStrictEqual([]);
  });

  it.each([
    ["O token é OAuth2 tucano", "O token é ••••"],
    ["O token é OAuth2: a1b2c3", "O token é ••••"],
    ["A senha é OAuth2", "A senha é ••••"],
    ["Senha - mínimo 8 caracteres, tucano2024", "Senha - ••••"],
    ["Senha: mínimo 8 caracteres", "Senha: ••••"],
    ["Pass: 80%", "Pass: ••••"],
    ["Pass: 80% ou mais\ntucano2024", "Pass: ••••"],
    ["Pass: 80% ou mais\ntucano azul bem forte mesmo", "Pass: ••••"],
    // Before it on the line, and further below.
    ["A senha é tucano e o token é OAuth2 do Google", "A senha é ••••"],
    ["senha tucano token - OAuth2 do Google", "senha ••••"],
    ["Senha - mínimo 8 caracteres\n\n\ntucano azul", "Senha - ••••"],
    ["Senha - mínimo 8 caracteres\nA senha é tucano", "Senha - ••••"],
    ["Senha - mínimo 8 caracteres\nUse tucano.", "Senha - ••••"],
    ...[
      "A nossa senha da loja nova continua sendo tucano",
      "A que a gente combinou na loja é tucano",
      'Aqui na loja nova todo mundo digita "tucano"',
      "Aqui na loja nova todo mundo digita tucanoAzul",
      "Aqui na loja nova todo mundo usa tucano",
      "Aqui na loja nova todo mundo digita Tuc@no",
    ].map((below) => [`Senha - mínimo 8 caracteres\n${below}`, "Senha - ••••"]),
  ])("still warns of %j, which may be one", (text, shown) => {
    expect(kinds(text)).toStrictEqual([["secret", shown]]);
  });

  it("reads each label where one comes right after another", () => {
    expect(kinds("PIN: Chave: tucano@example.com")).toStrictEqual([
      ["secret", "PIN: ••••"],
    ]);
  });

  it("knows a password by each of its names", () => {
    expect(kinds("Parola: mavi kuş")).toStrictEqual([
      ["secret", "Parola: ••••"],
    ]);
  });

  it("ends the columns of a table at an empty line", () => {
    const table = "| Loja | Senha |\n| --- | --- |\n| Centro | x9 |";
    expect(kinds(`${table}\n\n| Norte | azul |`)).toStrictEqual([
      ["secret", "| Centro | •••• |"],
    ]);
  });

  it("takes no title for the password of the one beside it", () => {
    expect(kinds("| Senha | Token novo |")).toStrictEqual([]);
  });

  it("takes no step under a sentence for a password", () => {
    expect(
      kinds("Siga estes passos para trocar a senha:\n1. Abra o app\n2. Saia")
    ).toStrictEqual([]);
  });

  it("keeps the most serious kinds when what isn't a password fills the list", () => {
    const links = listed(60, (at) => `https://example.com/v${at}`).join("\n");
    const { findings } = findingsIn(
      [
        { text: links, where: "Cores" },
        { text: "Escreva a ana@example.com", where: "Faro" },
      ],
      []
    );
    expect(findings).toHaveLength(50);
    expect(findings[0]).toStrictEqual({
      kind: "email",
      text: "ana@example.com",
      where: "Faro",
    });
  });

  it("keeps the password that has a label when a table fills the list", () => {
    const other = [
      "Senha do banco: tucano2024",
      "A senha é tucano123",
      "Escreva a vendas@example.com",
    ].join("\n");
    const seen = [
      ["secret", "Senha do banco: ••••"],
      ["secret", "A senha é ••••"],
      ["email", "vendas@example.com"],
    ];
    for (const title of ["Token", "Chave"]) {
      const table = rows(title, 70);
      for (const texts of [
        [{ text: `${table}\n\n${other}`, where: "Faro" }],
        [
          { text: table, where: "Cores" },
          { text: other, where: "Faro" },
        ],
      ]) {
        const { findings, more } = findingsIn(texts, []);
        expect(findings).toHaveLength(50);
        expect(more).toBeTruthy();
        expect(findings.map((f) => [f.kind, f.text])).toStrictEqual(
          expect.arrayContaining(seen)
        );
      }
    }
    // Even fifty others leave a place to some of the table.
    const mails = listed(60, mail);
    const { findings } = findingsIn(
      [{ text: `${rows("Token", 70)}\n\n${mails.join("\n")}`, where: "Faro" }],
      []
    );
    expect(findings.filter((f) => f.kind === "secret")).toHaveLength(10);
    expect(findings.filter((f) => f.kind === "email")).toHaveLength(40);
  });

  it("keeps many tables of what may be no password from filling the list together", () => {
    const { findings, more } = findingsIn(
      [
        ...listed(5, (at) => ({
          text: rows("Token", 12),
          where: `Cores ${at}`,
        })),
        { text: listed(40, mail).join("\n"), where: "Faro" },
      ],
      []
    );
    expect(more).toBeTruthy();
    expect(findings.filter((f) => f.kind === "secret")).toHaveLength(10);
    expect(findings.filter((f) => f.kind === "email")).toHaveLength(40);
  });

  it("says that the list doesn't hold everything only when it may not", () => {
    expect(sizeOf("")).toStrictEqual([0, false]);
    expect(sizeOf(listed(50, mail).join(" "))).toStrictEqual([50, false]);
    expect(sizeOf(listed(51, mail).join(" "))).toStrictEqual([50, true]);
    expect(sizeOf(listed(50, labeled).join("\n"))).toStrictEqual([50, false]);
    expect(sizeOf(`${listed(50, labeled).join("\n")}\n\n`)).toStrictEqual([
      50,
      false,
    ]);
    expect(sizeOf(listed(51, labeled).join("\n"))).toStrictEqual([50, true]);
  });

  it("finds a password whose line says what it opens", () => {
    expect(
      kinds(
        [
          "Senha do banco: tucano azul",
          "- **Senha do Wi-Fi (loja 2):** ipê 42",
          "Password for app.example.com: blue bird",
          "Token do painel: a1b2c3",
          "Veritabanı şifresi: mavi kuş",
          "SENHA_DO_BANCO=tucano",
          "**Senha do cofre**: tucano",
          "The password for the Wi-Fi is: blue bird",
          "Şifreniz: mavi kuş",
          "Client secret: blue bird",
          '"senha": "tucano azul"',
        ].join("\n")
      )
    ).toStrictEqual([
      ["secret", "Senha do banco: ••••"],
      ["secret", "- **Senha do Wi-Fi (loja 2):** ••••"],
      ["secret", "Password for app.example.com: ••••"],
      ["secret", "Token do painel: ••••"],
      ["secret", "Veritabanı şifresi: ••••"],
      ["secret", "SENHA_DO_BANCO=••••"],
      ["secret", "**Senha do cofre**: ••••"],
      ["secret", "The password for the Wi-Fi is: ••••"],
      ["secret", "Şifreniz: ••••"],
      ["secret", "Client secret: ••••"],
      ["secret", '"senha": ••••'],
    ]);
  });

  it("finds a password on the line below, and shows none of it", () => {
    expect(
      kinds(
        [
          "Senha do banco:",
          "tucano azul 912345678",
          "**Password:**",
          "",
          "`blue bird`",
          "Senhas:",
          "Senha do Wi-Fi: ipê",
          "Senha:",
        ].join("\n")
      )
    ).toStrictEqual([
      ["secret", "Senha do banco: ••••"],
      ["secret", "**Password:** ••••"],
      ["secret", "Senha do Wi-Fi: ••••"],
    ]);
  });

  it.each(["\r\n", "\r", "\u2028", "\u2029"])(
    "shows none of a password when a line ends in %j",
    (end) => {
      const found = [["secret", "senha: ••••"]];
      const people = ["Caio Lima"];
      for (const password of ["912345678", "Caio", "vendas@example.com"]) {
        expect(kinds(`senha: ${password}${end}fim`, people)).toStrictEqual(
          found
        );
        expect(kinds(`senha:${end}${password}${end}fim`, people)).toStrictEqual(
          found
        );
      }
    }
  );

  it.each([
    "Senha:\n```\nCaio 912345678\n```",
    "Senha:\n```text\nCaio 912345678\n```",
    "Senha:\n\n---\n\n- Caio 912345678",
    "Senha: Caio! 912345678",
    "Senha:\n \n\t\nCaio 912345678",
  ])("shows none of the password of %j", (text) => {
    expect(kinds(text, ["Caio Lima"])).toStrictEqual([
      ["secret", "Senha: ••••"],
    ]);
  });

  it("never shows a password that the sentence says before the sign", () => {
    expect(
      kinds(
        [
          "A senha do Wi-Fi é tucano123 (rede: Loja)",
          "The password is tucano123, network: Shop",
          "La clave es tucano azul, usuario: ana",
          "Şifre tucano123, kullanıcı: ana",
          "Use a senha Loja@24 no site: https://example.com",
          "Digite a senha tucanoazul e o usuário: ana",
          "Senha do Wi-Fi Loja@24 rede: Loja",
          "A senha do cofre tucanoazul e o usuário: ana",
          "Wi-Fi: senha tucano123, rede:",
          "Loja",
        ].join("\n")
      )
    ).toStrictEqual([
      ["secret", "A senha ••••"],
      ["secret", "The password ••••"],
      ["secret", "La clave ••••"],
      ["secret", "Şifre ••••"],
      ["secret", "Use a senha ••••"],
      ["secret", "Digite a senha ••••"],
      ["secret", "Senha ••••"],
      ["secret", "Wi-Fi: senha ••••"],
      ["link", "https://example.com"],
    ]);
  });

  it("still finds an address that a sentence about a password gives", () => {
    expect(
      kinds(
        [
          "Para trocar a senha: escreva a suporte@example.com ou veja https://example.com/senha",
          "Troca de senha no app: https://example.com/app",
          "When someone forgets their password:",
          "- Send them to https://example.com/reset",
          "See https://example.com/?access_token=abc and write to help@example.com",
        ].join("\n")
      )
    ).toStrictEqual([
      ["secret", "Para trocar a senha: ••••"],
      ["secret", "Troca de senha ••••"],
      [
        "secret",
        "See https://example.com/?access_token=•••• and write to help@example.com",
      ],
      ["email", "suporte@example.com"],
      ["email", "help@example.com"],
      ["link", "https://example.com/senha"],
      ["link", "https://example.com/app"],
      ["link", "https://example.com/reset"],
      ["link", "https://example.com/?access_token=••••"],
    ]);
  });

  it("doesn't take the title of a list, nor a count, for a password", () => {
    expect(
      kinds(
        [
          "**Pontos-chave:**",
          "- Atender Caio em https://example.com",
          "Palavras-chave: vendas, entrega",
          "Puntos clave: ventas",
          "The secret to a great headline: short words",
          "Token budget: keep it short",
          "Tokens per answer: 400",
        ].join("\n"),
        ["Caio Lima"]
      )
    ).toStrictEqual([
      ["link", "https://example.com"],
      ["person", "Caio"],
    ]);
  });

  it("still finds what else is in the text of a password", () => {
    expect(
      kinds(
        [
          "Senha do banco: tucano azul. Write to vendas@example.com.",
          "Senha:",
          "ipê 42; ask Caio.",
        ].join("\n"),
        ["Caio Lima"]
      )
    ).toStrictEqual([
      ["secret", "Senha do banco: ••••"],
      ["secret", "Senha: ••••"],
      ["email", "vendas@example.com"],
      ["person", "Caio"],
    ]);
  });

  it("says nothing of a password that isn't there", () => {
    expect(
      kinds(
        [
          "Never ask for a password. Answer: yes or no.",
          "A senha vence às 18:30.",
          "O chaveiro: azul.",
          "Peça a chave no balcão",
        ].join("\n")
      )
    ).toStrictEqual([]);
    expect(kinds("A chave fica em https://example.com/cofre")).toStrictEqual([
      ["link", "https://example.com/cofre"],
    ]);
  });

  it.each([
    ["https://hooks.slack.com/", "services/T00000000/B00000000/a1B2c3D4e5F6"],
    ["https://hooks.slack.com/", "workflows/T00000000/A00000000/1/a1B2c3D4"],
    ["https://discord.com/api/webhooks/", "100000000000000000/a1B2c3D4-e5F6"],
    ["https://example.webhook.office.com/", "webhookb2/a1B2c3D4@e5F6/g7H8"],
    ["https://hooks.slack.com:443/", "services/T00000000/B00000000/a1B2c3"],
    ["https://outlook.office.com/webhook/", "a1B2@c3D4/IncomingWebhook/e5F6"],
    ["https://hook.eu1.make.com/", "a1b2c3d4e5f6"],
    ["https://api.telegram.org/bot", "100000000:a1B2c3D4/sendMessage"],
    ["https://hooks.zapier.com/", "hooks/catch/100000/a1b2c3/"],
    ["https://chat.googleapis.com/v1/spaces/", "a1B2/messages?key=c3D4"],
    ["https://a.example.com:443/run?sv=1.0&sig=", "a1B2c3D4-e5F6"],
    ["https://a.example.com/in?user=ana&pass=", "a1B2c3D4"],
  ])("never shows the whole address of a webhook of %s", (host, key) => {
    const found = kinds(`Post to ${host}${key} at noon.`);
    expect(found).toStrictEqual([
      ["secret", `Post to ${host}•••• at noon.`],
      ["link", `${host}••••`],
    ]);
  });

  it("shows none of a password in an address that has an @ of its own", () => {
    expect(
      kinds("Use postgres://app:a1@B2@c3@db.example.com/loja here")
    ).toStrictEqual([
      ["secret", "Use postgres://app:••••@db.example.com/loja here"],
    ]);
    expect(
      kinds("https://ana:a1@example.com?cc=vendas@example.org")
    ).toStrictEqual([
      ["secret", "https://ana:••••@example.com?cc=vendas@example.org"],
      ["email", "vendas@example.org"],
      ["link", "https://ana:••••@example.com?cc=vendas@example.org"],
    ]);
  });

  it("finds a name with any character that a name may have", () => {
    expect(
      kinds("Ask Ana-Maria Souza, D'Ávila or J. (Jo) [x]*.", [
        "Ana-Maria Souza",
        "D'Ávila",
        "J. (Jo) [x]*",
        "a^b$c|d{2}+?/\\",
      ])
    ).toStrictEqual([
      ["person", "Ana-Maria Souza"],
      ["person", "D'Ávila"],
      ["person", "J. (Jo) [x]*"],
      ["person", "Ana-Maria"],
    ]);
  });

  it("says nothing of ordinary text", () => {
    expect(
      kinds("On 2026-12-24 answer 3 of 10 questions, v1.2.3, about caiobas.", [
        "Caio Lima",
      ])
    ).toStrictEqual([]);
  });

  // How long hiding the keys alone takes here, line by line: what a machine's speed
  // changes, it changes in both.
  const ORDINARY = filled("Answer in two sentences.\n");
  const hiding = taken(() => {
    for (const line of ORDINARY.split("\n")) {
      maskSecrets(line);
    }
  }, 5);

  it(
    "takes little more than hiding the keys of a long text of short lines",
    () => {
      const reading = taken(() => {
        findingsIn([{ text: ORDINARY, where: "Faro" }], ["Bia Souza"]);
      }, 5);
      expect(reading / hiding).toBeLessThan(3);
    },
    SLOW
  );

  it(
    "answers fast to a password with very many signs of a cell",
    () => {
      const text = `| senha | ${filled("ab|")}`;
      const reading = taken(() => {
        findingsIn([{ text, where: "Faro" }], ["Bia Souza"]);
      }, 1);
      expect(reading / hiding).toBeLessThan(15);
    },
    SLOW
  );

  it(
    "answers fast to very many labels over a very long line",
    () => {
      const half = AGENT_FILE.text / 2;
      const text = `${filled("pin: x9 ").slice(0, half)}\n${" ".repeat(half)}a`;
      const reading = taken(() => {
        findingsIn([{ text, where: "Faro" }], ["Bia Souza"]);
      }, 1);
      expect(reading / hiding).toBeLessThan(60);
    },
    SLOW
  );

  it(
    "answers fast to very many pins over the number that tells what they are",
    () => {
      const text = `${filled("pins ")}\n4821`;
      const reading = taken(() => {
        findingsIn([{ text, where: "Faro" }], ["Bia Souza"]);
      }, 1);
      expect(reading / hiding).toBeLessThan(60);
    },
    SLOW
  );

  it(
    "answers fast to short rows under a title of very many columns",
    () => {
      const text = `${"|senha".repeat(8000)}|\n|-|\n${filled("|a|\n")}`;
      const reading = taken(() => {
        findingsIn([{ text, where: "Faro" }], ["Bia Souza"]);
      }, 1);
      expect(reading / hiding).toBeLessThan(60);
    },
    SLOW
  );

  it(
    "answers fast to a row of very many glued cells under titles with a sign",
    () => {
      const columns = 16_000;
      const text = `${"|senha:".repeat(columns)}|\n|-|\n| a${"|a".repeat(columns)} |`;
      const reading = taken(() => {
        findingsIn([{ text, where: "Faro" }], ["Bia Souza"]);
      }, 1);
      expect(reading / hiding).toBeLessThan(15);
    },
    SLOW
  );

  it.each(["a", "1 ", "@", "a.", "https://", "senha:", "-"])(
    "answers fast to a long text of %j",
    (piece) => {
      const reading = taken(() => {
        findingsIn([{ text: filled(piece), where: "Faro" }], ["Bia Souza"]);
      }, 1);
      expect(reading / hiding).toBeLessThan(60);
    },
    SLOW
  );

  it.each([
    ["senha ", ""],
    ["senha: a. ", ""],
    ["senha:\n", ""],
    ["senha:\n- ", ""],
    ["senha:**", ""],
    ["senha do ", ""],
    ["senha_", ""],
    ["senha (a ", ""],
    ["token of ", ""],
    ["a-", ""],
    ["https://hooks.slack.com/", ""],
    [`${"-".repeat(30)}senha${" ".repeat(78)}x\n`, ""],
    ["senha - ", ""],
    ["senha é ", ""],
    ["pass: ", ""],
    ["userPassword: a ", ""],
    ["?token=a&", ""],
    ["## senha\n", ""],
    ["| senha | a |\n", ""],
    ["|senha", ""],
    ['senha: "a ', ""],
    ["password: “a ", ""],
    ["senha: |\n  a\n", ""],
    ["senhas:\n- a: b\n", ""],
    ["- a: ", ""],
    ["| a/b/senha ", ""],
    ["código do ", "PIN: 4821"],
    ["token é oauth2 do ", ""],
    // What repeats, and then what doesn't match it.
    [" ", "x"],
    ["\t", "x"],
    ["* ", "x"],
    ["`", "x"],
    ["-", "x"],
  ])(
    "answers fast to a long text of %j and then %j",
    (piece, end) => {
      const text = `senha:\n${filled(piece)}${end}`;
      const reading = taken(() => {
        findingsIn([{ text, where: "Faro" }], ["Bia Souza"]);
      }, 1);
      expect(reading / hiding).toBeLessThan(60);
    },
    SLOW
  );

  it.each([
    ["| senha:", " ", "x |\n|---|---|"],
    ["| senha", " ", "x |\n|---|---|"],
    ["- name: a", " ", "x\n  value: b"],
    ["- name: ", "a", " x\n  value: b"],
    ["| Usuário/Senha | bia | ", "1", " a |\n|---|---|---|"],
    ["| Usuário/Senha | b", " ", "x | tucano9 |"],
    ["senha: ", "‘a ", "’"],
    ["", "- Senhas:\n* Senhas:\n", "fim"],
  ])(
    "answers fast to %j and then very many of %j",
    (start, piece, end) => {
      const text = `${start}${filled(piece)}${end}`;
      const reading = taken(() => {
        findingsIn([{ text, where: "Faro" }], ["Bia Souza"]);
      }, 1);
      expect(reading / hiding).toBeLessThan(60);
    },
    SLOW
  );
});
