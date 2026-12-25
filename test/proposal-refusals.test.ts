// What the person reads of a proposal the server didn't take, or that the
// answer was cut at (src/shared/proposal-refusals.ts).
import { describe, expect, it } from "vitest";

import { FILE_SPEC } from "../src/shared/agent-made-files";
import { SERVICE_TOOL_NAMES } from "../src/shared/agent-service-tools";
import type { ServiceTool } from "../src/shared/agent-service-tools";
import {
  actionBack,
  besidesFile,
  bothRefusals,
  missesPage,
  onlyMemory,
  proposalRefusal,
  proposalRefusalNote,
  routineRunNote,
  untold,
} from "../src/shared/proposal-refusals";
import type { ProposalRefusal } from "../src/shared/proposal-refusals";
import { routineRefusalNote } from "../src/shared/routine-refusals";
import { TOOL_NAMES } from "../src/shared/tool-approvals";
import type {
  FunctionTool,
  ToolCall,
  ToolName,
} from "../src/shared/tool-approvals";
import { wikiRefusalNote } from "../src/shared/wiki-refusals";

const NOW = new Date(2026, 11, 24, 11, 5).getTime();
const call = (name: string, args: unknown = {}): ToolCall => ({
  arguments: JSON.stringify(args),
  name,
});
const task = (due: string | null = null): ToolCall =>
  call("create_task", {
    agent_does_it: false,
    due,
    notes: null,
    title: "Call the supplier",
  });
const channel = call("create_channel", { name: "supplier", topic: null });
const routine = call("create_routine", { times: ["9h"] });
const page = call("create_wiki_page", { text: " ", title: "Pears" });
const action = call("service_propose", {
  arguments: "{}",
  service: "Tracker",
  tool: "close_issue",
});
const file = call("make_file", {
  format: "docx",
  message: "Here it is",
  name: "Prices",
});
const change = call("edit_wiki_page", {
  new: "Friday",
  old: "Monday",
  page: "Orchard",
});

const why = (
  answer: { calls?: ToolCall[]; dropped?: string[]; text?: string },
  {
    dm = true,
    looked = false,
    offered = TOOL_NAMES,
    services = SERVICE_TOOL_NAMES,
    tools = [FILE_SPEC],
    wiki = true,
  }: {
    dm?: boolean;
    looked?: boolean;
    offered?: readonly ToolName[];
    services?: readonly ServiceTool[];
    tools?: readonly FunctionTool[];
    wiki?: boolean;
  } = {}
): ProposalRefusal | undefined =>
  proposalRefusal(
    { text: "Done", ...answer },
    { dm, looked, offered, services, tools, wiki },
    NOW
  );

const note = (refusal: ProposalRefusal): string =>
  proposalRefusalNote(refusal, NOW);

describe("a proposal that wasn't made", () => {
  it("is told apart from an answer that proposes, looks something up, asks or only talks", () => {
    for (const calls of [
      [],
      [task("2027-01-15")],
      [channel],
      [call("ask_question")],
      [call("wiki_search"), call("docs_read")],
      [call("wiki_search"), call("ask_question")],
      [file],
      [action],
    ]) {
      expect(why({ calls })).toBeUndefined();
    }
    expect(why({ dropped: ["wiki_search", "ask_question"] })).toBeUndefined();
    expect(why({})).toBeUndefined();
  });

  it("was cut with the answer, whatever it called for", () => {
    for (const name of [
      ...TOOL_NAMES,
      "make_file",
      "service_propose",
      "send_email",
    ]) {
      expect(why({ dropped: ["wiki_search", name, name] })).toStrictEqual({
        called: [name],
        why: "cut",
      });
    }
  });

  it("makes no sense, came with something else or isn't theirs to have", () => {
    expect(why({ calls: [task("2026-02-30")] })).toStrictEqual({
      called: ["create_task"],
      why: "unclear",
    });
    for (const beside of [task(), channel, routine, call("wiki_search")]) {
      expect(why({ calls: [task(), beside] })).toMatchObject({
        why: "together",
      });
    }
    const offered: ToolName[] = ["create_task"];
    expect(why({ calls: [channel] }, { offered })).toStrictEqual({
      called: ["create_channel"],
      why: "unavailable",
    });
    // Once it looked something up, what it could propose before is offered no more.
    expect(
      why({ calls: [channel] }, { looked: true, offered: [] })
    ).toMatchObject({ why: "together" });
    // A routine keeps reasons of its own.
    expect(why({ calls: [routine] }, { dm: false, offered })).toMatchObject({
      why: "elsewhere",
    });
    expect(why({ calls: [routine] })).toMatchObject({ why: "unclear" });
  });

  it("is an action or a file that came alone and can't be read, or an action that isn't offered", () => {
    const called = ["service_propose"];
    for (const args of [{}, { service: "Tracker" }, { tool: "x" }, []]) {
      expect(why({ calls: [call("service_propose", args)] })).toStrictEqual({
        called,
        why: "unclear",
      });
    }
    // With all it needs or not, and whatever it looked up before.
    for (const calls of [[action], [call("service_propose")]]) {
      for (const looked of [false, true]) {
        expect(
          why({ calls }, { looked, services: ["service_read"] })
        ).toStrictEqual({ called, why: "unavailable" });
      }
    }
    expect(why({ calls: [call("make_file")] })).toStrictEqual({
      called: ["make_file"],
      why: "unclear",
    });
    // A file is left out only when time is short, which is no reason of its own.
    for (const calls of [[file], [call("make_file")]]) {
      expect(why({ calls }, { tools: [] })).toBeUndefined();
    }
  });

  it("leaves no question to an action that came back alone", () => {
    const alone = why({ calls: [call("service_propose")] });
    expect(actionBack(alone)).toBeTruthy();
    expect(actionBack(why({ calls: [action] }, { services: [] }))).toBeTruthy();
    // It may ask which of two, or what goes in a file.
    expect(actionBack(why({ calls: [action, action] }))).toBeFalsy();
    expect(actionBack(why({ calls: [call("make_file")] }))).toBeFalsy();
    expect(actionBack(undefined)).toBeFalsy();
  });

  it("keeps the reasons of a wiki page while it is the only thing missed", () => {
    const unread = TOOL_NAMES.filter((name) => name !== "edit_wiki_page");
    const remember = call("remember", { text: "Prefers PDF" });
    for (const [calls, o, reason] of [
      [[page], {}, "unclear"],
      [[page], { offered: ["create_task"], wiki: false }, "access"],
      [[page, call("wiki_read")], {}, "together"],
      [[page, page], {}, "together"],
      [[page, remember], {}, "together"],
      // Once it read anything but the wiki, a page is offered no more.
      [[page], { looked: true, offered: [] }, "together"],
      [[change], { offered: unread }, "unread"],
    ] as const) {
      const refusal = why({ calls: [...calls] }, o);
      expect(refusal).toMatchObject({ why: reason });
      expect(refusal && missesPage(refusal)).toBeTruthy();
      expect(refusal && note(refusal)).toBe(wikiRefusalNote(reason));
    }
    // With something else, the note tells of both.
    expect(why({ calls: [page, task()] })).toStrictEqual({
      called: ["create_wiki_page", "create_task"],
      why: "together",
    });
    expect(missesPage({ called: ["create_task"], why: "cut" })).toBeFalsy();
  });

  it("counts the file, the action or the unknown tool it came with, and not a lookup or a question", () => {
    const memory = call("remember", { text: "Prefers PDF" });
    for (const name of ["make_file", "service_propose", "send_email"]) {
      const refusal = why({ calls: [memory, call(name)] });
      expect(refusal).toStrictEqual({
        called: ["remember", name],
        why: "together",
      });
      // The words next to it are about more than the memory.
      expect(refusal && onlyMemory(refusal)).toBeFalsy();
    }
    for (const name of ["wiki_search", "ask_question"]) {
      expect(why({ calls: [memory, call(name)] })).toStrictEqual({
        called: ["remember"],
        why: "together",
      });
    }
    // Alone, the file could be made there, whatever else couldn't.
    expect(
      why({ calls: [channel, call("make_file")] }, { offered: [] })
    ).toMatchObject({ why: "together" });
  });

  it("no longer misses the file once the answer makes it", () => {
    expect(
      besidesFile({ called: ["make_file", "create_task"], why: "together" })
    ).toStrictEqual({ called: ["create_task"], why: "together" });
    expect(
      besidesFile({ called: ["make_file"], why: "together" })
    ).toBeUndefined();
    // Of a tool there is none of, it says that part wasn't done: the file was.
    const left = besidesFile({
      called: ["send_email", "make_file"],
      why: "unavailable",
    });
    expect(left).toStrictEqual({ called: ["send_email"], why: "unavailable" });
    expect(left && proposalRefusalNote(left, NOW, true)).toBe(
      "Parte do que tentei fazer não foi feita. Não consigo fazer isso para você nesta conversa."
    );
    // What has words of its own keeps them.
    expect(
      proposalRefusalNote({ called: ["create_task"], why: "cut" }, NOW, true)
    ).toMatch(/^Nenhuma tarefa foi criada\. /u);
  });

  it("knows when the words are about something its note doesn't tell of", () => {
    const listed: ProposalRefusal = {
      called: ["create_task"],
      why: "together",
    };
    const memory: ProposalRefusal = { called: ["remember"], why: "together" };
    expect(untold(listed)).toBeFalsy();
    expect(untold(listed, [task(), call("wiki_search")])).toBeFalsy();
    expect(untold(listed, [call("make_file")])).toBeTruthy();
    expect(untold(memory, [call("remember")])).toBeFalsy();
    expect(
      untold(memory, [call("remember"), call("wiki_search")])
    ).toBeTruthy();
  });

  it("was no proposal at all, and its words may still call it done", () => {
    const calls = [call("send_email", { to: "Caio" })];
    expect(why({ calls })).toStrictEqual({
      called: ["send_email"],
      why: "unavailable",
    });
    // With no words nothing is called done.
    expect(why({ calls, text: " " })).toBeUndefined();
    // Next to a lookup or a question it goes on, and what it says then may call it done.
    for (const name of ["wiki_search", "ask_question"]) {
      for (const looked of [false, true]) {
        expect(
          why({ calls: [...calls, call(name)], text: "" }, { looked })
        ).toStrictEqual({ called: ["send_email"], why: "unavailable" });
      }
    }
  });

  it("was a file or an action in a service, which nobody gets next to another call", () => {
    for (const name of ["make_file", "service_propose"]) {
      for (const beside of [name, "wiki_search", "ask_question"]) {
        expect(
          why({ calls: [call(name), call(beside)], text: "" })
        ).toStrictEqual({ called: [name], why: "together" });
      }
    }
    expect(
      why({ calls: [call("make_file"), call("service_propose")] })
    ).toStrictEqual({
      called: ["make_file", "service_propose"],
      why: "together",
    });
  });

  it("adds up over the rounds of an answer, with the last reason", () => {
    const first = why({ calls: [task(), channel] });
    const then = why({ dropped: ["create_task"] });
    expect(bothRefusals(first, undefined)).toBe(first);
    expect(bothRefusals(undefined, then)).toBe(then);
    expect(bothRefusals(first, then)).toStrictEqual({
      called: ["create_task", "create_channel"],
      why: "cut",
    });
    // A memory goes without saying, and so does why it wasn't kept.
    const memory = why({ dropped: ["remember"] });
    expect(bothRefusals(first, memory)).toStrictEqual({
      called: ["create_task", "create_channel", "remember"],
      why: "together",
    });
    expect(bothRefusals(memory, first)).toMatchObject({ why: "together" });
    expect(bothRefusals(memory, memory)).toStrictEqual({
      called: ["remember"],
      why: "cut",
    });
  });

  it("asks nobody for it again after a routine's run, whatever the reason", () => {
    const reason =
      "Numa rotina eu só leio e respondo: não há ninguém ali para aprovar outra coisa.";
    const whys: ProposalRefusal["why"][] = [
      "blocked",
      "cut",
      "elsewhere",
      "together",
      "unavailable",
      "unclear",
    ];
    for (const because of whys) {
      const refusal = { called: ["create_task", "remember"], why: because };
      expect(routineRunNote(refusal)).toBe(
        `Nenhuma tarefa foi criada. ${reason}`
      );
    }
    expect(
      routineRunNote({
        called: ["create_wiki_page", "edit_wiki_page"],
        why: "access",
      })
    ).toBe(`Nada foi salvo na wiki. ${reason}`);
    const unknown: ProposalRefusal = {
      called: ["constructor", "create_task"],
      why: "unavailable",
    };
    expect(routineRunNote(unknown)).toBe(`Nada foi feito. ${reason}`);
    expect(routineRunNote(unknown, true)).toBe(
      `Parte do que tentei fazer não foi feita. ${reason}`
    );
    expect(routineRunNote({ called: ["remember"], why: "unavailable" })).toBe(
      `Nada foi guardado na minha memória. ${reason}`
    );
  });

  it("isn't worth asking for again on its own when there is no such tool", () => {
    // It came with a file that was made since, or with a memory, which goes without saying.
    for (const called of [["send_email"], ["remember", "constructor"]]) {
      expect(note({ called, why: "together" })).toBe(
        "Nada foi feito. Não consigo fazer isso para você nesta conversa."
      );
    }
    // What it came with is, while nobody got it either.
    for (const real of ["make_file", "create_task", "service_propose"]) {
      expect(note({ called: ["send_email", real], why: "together" })).toMatch(
        /^Nada foi feito\. Só consigo /u
      );
    }
  });

  it("is told by what wasn't made, and why", () => {
    expect(note({ called: ["create_task"], why: "cut" })).toBe(
      "Nenhuma tarefa foi criada. A resposta passou do limite de tamanho antes de eu terminar. Peça de novo, numa mensagem só para isso."
    );
    // A memory next to it goes without saying.
    expect(
      note({
        called: ["create_routine", "remember", "create_channel"],
        why: "together",
      })
    ).toMatch(
      /^Nenhuma rotina foi criada\. Nenhum canal foi criado\. Só consigo /u
    );
    expect(note({ called: ["remember"], why: "cut" })).toMatch(
      /^Nada foi guardado na minha memória\./u
    );
    expect(
      note({ called: ["remember", "make_file"], why: "together" })
    ).toMatch(/^Nenhum arquivo foi feito\. Só consigo /u);
    expect(note({ called: ["service_propose"], why: "cut" })).toMatch(
      /^Nada foi mudado no serviço conectado\. A resposta /u
    );
    // Why its service can't take an action, only that service's own check tells (connector-use.ts).
    expect(note({ called: ["service_propose"], why: "blocked" })).toBe(
      "Nada foi mudado no serviço conectado. Este serviço não está entre os destinos que a sua equipe permite. O dono ou um administrador pode incluir em Destinos permitidos."
    );
    expect(note({ called: ["service_propose"], why: "reads" })).toMatch(
      /^Nada foi mudado no serviço conectado\. Não consegui montar /u
    );
    // Only the database tells these two of a page (wiki-proposals.ts).
    for (const reason of ["passage", "taken"] as const) {
      expect(note({ called: ["edit_wiki_page"], why: reason })).toBe(
        wikiRefusalNote(reason)
      );
      expect(
        note({ called: ["edit_wiki_page", "create_routine"], why: reason })
      ).toMatch(
        /^Nada foi salvo na wiki\. Nenhuma rotina foi criada\. Não consegui /u
      );
    }
    // One it would create and one it would change are told of once.
    expect(
      note({ called: ["create_wiki_page", "edit_wiki_page"], why: "cut" })
    ).toMatch(/^Nada foi salvo na wiki\. A resposta /u);
    // Asked again, a page too long is cut again: it says how to have it instead. A memory next to it changes nothing.
    for (const called of [
      ["create_wiki_page"],
      ["edit_wiki_page"],
      ["create_wiki_page", "edit_wiki_page", "remember"],
    ]) {
      expect(note({ called, why: "cut" })).toBe(
        "Nada foi salvo na wiki. A resposta passou do limite de tamanho antes de eu terminar. Peça uma página menor, ou uma parte dela por vez."
      );
    }
    // Next to something else, the page may not be what was too long.
    expect(
      note({ called: ["create_wiki_page", "create_task"], why: "cut" })
    ).toBe(
      "Nada foi salvo na wiki. Nenhuma tarefa foi criada. A resposta passou do limite de tamanho antes de eu terminar. Peça de novo, numa mensagem só para isso."
    );
    // Something with no words of its own says it for all.
    for (const called of [["send_email"], ["create_task", "one_day_a_tool"]]) {
      expect(note({ called, why: "cut" })).toMatch(
        /^Nada foi feito\. A resposta /u
      );
    }
    // Whatever it is called, as what every object has, or nothing that can be read.
    for (const name of ["constructor", "toString", "__proto__", ""]) {
      expect(note({ called: [name], why: "cut" })).toBe(
        "Nada foi feito. A resposta passou do limite de tamanho antes de eu terminar. Peça de novo, numa mensagem só para isso."
      );
      expect(why({ calls: [call(name)] })).toStrictEqual({
        called: [name],
        why: "unavailable",
      });
    }
    // What a routine says of itself stays, but for a cut, which it never told.
    for (const reason of [
      "elsewhere",
      "past",
      "together",
      "unclear",
    ] as const) {
      expect(note({ called: ["create_routine"], why: reason })).toBe(
        routineRefusalNote(reason, NOW)
      );
    }
    expect(note({ called: ["create_routine"], why: "cut" })).toMatch(
      /^Nenhuma rotina foi criada\. A resposta /u
    );
  });
});
