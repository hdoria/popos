// A file an agent makes and attaches to its answer on PostgreSQL (docs/postgres-agents.md, "Files the agent makes"):
// who opens it, the two rounds it takes, and that an answer that never goes out leaves nothing behind. What is inside
// each file has its own tests (made-files.test.ts). The AI service is a transport of the test's own, through the
// server's own client: nothing reaches OpenAI. These tests start real PostgreSQL servers in Docker, so they run only
// with POSTGRES_PROOF=1.
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { Pool } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { PostgresAdministration } from "../src/core/postgres/administration";
import { agentChat } from "../src/core/postgres/agent-chat";
import { AgentMemories, keepMemory } from "../src/core/postgres/agent-memories";
import { PostgresChannels } from "../src/core/postgres/channels";
import { PostgresMessageEdits } from "../src/core/postgres/message-edits";
import { openAiService } from "../src/core/postgres/openai-responses";
import { PostgresPeople } from "../src/core/postgres/people";
import { answerRpc } from "../src/core/postgres/server-messages";
import { extractFile } from "../src/core/wiki-extract";
import {
  FILE_CALLED,
  FILE_TOOL,
  MADE_BEFORE_RULE,
  MADE_FILES,
  writingRule,
} from "../src/shared/agent-made-files";
import { AGENT_LIMITS } from "../src/shared/agents";
import { L, setLang } from "../src/shared/lang";
import type { Message } from "../src/shared/types";
import {
  cleanProof,
  defaultRevocations,
  discardRevocations,
  FIXTURE,
  loadProof,
  prepareProof,
  revocationsOf,
  startInstallation,
} from "./helpers/postgres-proof";
import type { ProofInstallation } from "./helpers/postgres-proof";

const { owner } = FIXTURE;

// What the server sends the AI service.
const Sent = z.object({
  input: z.array(
    z.object({
      // A call and its result have none.
      content: z.unknown().optional(),
      output: z.string().optional(),
      role: z.string().optional(),
      type: z.string().optional(),
    })
  ),
  instructions: z.string(),
  max_output_tokens: z.number(),
  tools: z.array(z.object({ name: z.string() })).optional(),
});
type Body = z.infer<typeof Sent>;
type Step = () => unknown;

let serial = 0;
const says = (text: string) => ({
  content: [{ text, type: "output_text" }],
  type: "message",
});
const makes = (args: object = {}) => {
  serial += 1;
  return {
    arguments: JSON.stringify({
      format: "docx",
      message: "Here is the plan.",
      name: "Launch plan",
      ...args,
    }),
    call_id: `call_${serial}`,
    name: FILE_TOOL,
    type: "function_call",
  };
};
const both = () => [makes(), makes({ name: "Other" })];
const names = (body: Body | undefined): string[] =>
  body?.tools?.map((tool) => tool.name) ?? [];

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "files an agent makes on PostgreSQL",
  () => {
    let root = "";
    let alpha: ProofInstallation;
    let pool: Pool;
    let server: ReturnType<typeof agentChat>;
    let bodies: Body[] = [];
    let steps: Step[] = [];
    let failures: unknown[] = [];

    // The server, as it starts: `steps` are what the model answers next, then "Done." for ever.
    const start = async (): Promise<void> => {
      const service = openAiService(
        { TUCANO_OPENAI_API_KEY: "sk-test-not-a-real-key-0000" },
        async (_url, init) => {
          bodies.push(Sent.parse(JSON.parse(init.body)));
          const out = await (steps.shift() ?? (() => says("Done.")))();
          return {
            json: async () =>
              await Promise.resolve({
                output: Array.isArray(out) ? out : [out],
                status: "completed",
              }),
            status: 200,
          };
        }
      );
      if (service === undefined) {
        throw new Error("No service");
      }
      server = agentChat(pool, {
        fileFailed: (error) => {
          failures.push(error);
        },
        limits: { timeoutMs: 5000 },
        revocations: revocationsOf(alpha),
        service,
      });
      await server.replies.start();
    };

    beforeAll(async () => {
      setLang("en");
      root = path.join(mkdtempSync(path.join(tmpdir(), "pg-made-files-")), "p");
      mkdirSync(root);
      await prepareProof(root);
      const [first] = loadProof(root);
      if (first === undefined) {
        throw new Error("No installation");
      }
      alpha = first;
      pool = await startInstallation(first);
    }, 300_000);

    afterEach(async () => {
      await server.replies.stop();
    });

    afterAll(async () => {
      await pool?.end();
      if (root && existsSync(path.join(root, "proof.json"))) {
        await cleanProof(root);
      }
      if (root) {
        discardRevocations(defaultRevocations(root));
      }
    }, 120_000);

    const newcomer = async (): Promise<string> => {
      const { code } = await new PostgresAdministration(pool).createInvite(
        owner,
        { role: "member" }
      );
      serial += 1;
      const joined = await new PostgresPeople(pool).join(
        code,
        `Person ${serial}`
      );
      if ("error" in joined) {
        throw new Error(joined.error);
      }
      return joined.person.id;
    };

    const setup = async (handle: string) => {
      bodies = [];
      steps = [];
      failures = [];
      await start();
      const actor = await newcomer();
      const agent = await server.agents.create(owner, { handle, name: handle });
      const { id: dm } = await server.agents.openDm(actor, agent.id);
      const settle = async (): Promise<void> => {
        await server.replies.idle();
        await server.chat.idle();
      };
      const ask = async (conversationId = dm, text = "Make me a file") => {
        await answerRpc(server.chat, { id: actor }, "sendMessage", {
          conversationId,
          text,
        });
        await settle();
        const { rows } = await pool.query<{
          id: string;
          reason: string | null;
          request_id: string;
          status: string;
        }>(
          "SELECT id, status, reason, request_id FROM agent_replies WHERE agent_id = $1 ORDER BY created_at DESC, id LIMIT 1",
          [agent.id]
        );
        const [reply] = rows;
        if (reply === undefined) {
          throw new Error("No reply");
        }
        return reply;
      };
      // What the agent said there, oldest first, as this person reads it.
      const said = async (
        conversationId = dm,
        id = actor
      ): Promise<Message[]> => {
        const page = await server.chat.olderMessages(
          { id },
          { before: Date.now() + 60_000, conversationId }
        );
        return page.messages.filter((m) => m.author.kind === "agent");
      };
      const running = async (): Promise<string> => {
        const { rows } = await pool.query<{ id: string }>(
          "SELECT id FROM agent_replies WHERE agent_id = $1 AND status = 'running'",
          [agent.id]
        );
        return rows[0]?.id ?? "";
      };
      return { actor, agent, ask, dm, running, said, settle };
    };

    // Every file kept in the conversation, whoever reads it.
    const kept = async (conversationId: string): Promise<number> => {
      const { rows } = await pool.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM message_attachments a JOIN messages m ON m.id = a.message_id WHERE m.conversation_id = $1",
        [conversationId]
      );
      return rows[0]?.n ?? 0;
    };
    const opens = async (id: string, file: string | undefined) =>
      await server.chat.attachmentFile({ id }, file ?? "");

    it("goes out with the answer, and only who reads the answer opens it", async () => {
      const { actor, ask, said } = await setup("writer");
      const other = await newcomer();
      const stranger = await newcomer();
      const channels = new PostgresChannels(pool, server.chat);
      const room = await channels.createChannel(
        { id: owner },
        { name: "launch", people: [actor, other] }
      );
      steps = [() => makes(), () => says("# Plan\n\nStart on Monday.")];
      await expect(ask(room, "@writer write the plan")).resolves.toMatchObject({
        reason: null,
        status: "done",
      });

      const answers = await said(room, other);
      expect(answers).toHaveLength(1);
      expect(answers[0]).toMatchObject({
        attachments: [{ kind: "file", name: "Launch plan.docx" }],
        text: "Here is the plan.",
      });
      const file = answers[0]?.attachments?.[0]?.id;
      const read = await opens(other, file);
      expect(read).toMatchObject({ kind: "file", name: "Launch plan.docx" });
      await expect(
        extractFile("a.docx", read?.data ?? Buffer.alloc(0))
      ).resolves.toBe("Plan\n\nStart on Monday.");

      // Never in, and no longer in.
      await expect(opens(stranger, file)).resolves.toBeUndefined();
      await server.chat.setChannelPeople(
        { id: owner },
        { id: room, people: [actor] }
      );
      await expect(opens(other, file)).resolves.toBeUndefined();
      await expect(opens(actor, file)).resolves.toBeDefined();

      // It goes with the conversation.
      await channels.deleteConversation({ id: owner }, { id: room });
      await expect(opens(actor, file)).resolves.toBeUndefined();
      const { rowCount } = await pool.query(
        "SELECT 1 FROM message_attachments WHERE id = $1",
        [file]
      );
      expect(rowCount).toBe(0);
    }, 60_000);

    it("asks for what goes in the file in a round of its own, with nothing to call", async () => {
      const { ask } = await setup("rounds");
      steps = [() => makes({ format: "pdf" }), () => says("Text")];
      const reply = await ask();
      expect(bodies).toHaveLength(2);
      const [first, second] = bodies;
      expect(names(first).at(-1)).toBe(FILE_TOOL);
      expect(first?.max_output_tokens).toBe(AGENT_LIMITS.outputTokens);
      expect(names(second)).toStrictEqual([]);
      expect(second?.max_output_tokens).toBe(MADE_FILES.outputTokens);
      expect(second?.instructions).toContain(
        writingRule({ format: "pdf", message: "", name: "" })
      );
      expect(second?.input.at(-1)).toMatchObject({
        output: FILE_CALLED,
        type: "function_call_output",
      });
      const { rows } = await pool.query(
        "SELECT tool, status FROM reply_receipts WHERE reply_id = $1 ORDER BY round",
        [reply.id]
      );
      expect(rows).toStrictEqual([
        { status: "ok", tool: FILE_TOOL },
        { status: "ok", tool: null },
      ]);
    }, 60_000);

    it.each([
      ["pdf", "pdf", "%PDF-"],
      ["xlsx", "file", "PK"],
    ])(
      "makes a %s too",
      async (format, kind, head) => {
        const { actor, ask, said } = await setup(`maker-${format}`);
        steps = [() => makes({ format }), () => says("a,b\n1,=2")];
        await ask();
        const [answer] = await said();
        expect(answer?.attachments).toMatchObject([
          { kind, name: `Launch plan.${format}` },
        ]);
        const file = await opens(actor, answer?.attachments?.[0]?.id);
        expect(file?.data.subarray(0, head.length).toString()).toBe(head);
      },
      60_000
    );

    it("tells the agent, the next time, that it can't open it again", async () => {
      const { ask, dm } = await setup("again");
      steps = [() => makes(), () => says("The plan")];
      await ask();
      expect(bodies[0]?.instructions).not.toContain(MADE_BEFORE_RULE);
      await ask(dm, "Now shorter");
      expect(bodies[2]?.instructions).toContain(MADE_BEFORE_RULE);
      // Its own words come back as it said them, or it would write the note about the file as part of an answer.
      expect(bodies[2]?.input).toContainEqual({
        content: "Here is the plan.",
        role: "assistant",
      });
    }, 60_000);

    it("keeps nothing of an answer stopped while it writes the file", async () => {
      const { actor, ask, dm, running, said } = await setup("stopped");
      steps = [
        () => makes(),
        async () => {
          await server.replies.cancel(actor, await running());
          return says("The plan");
        },
      ];
      await expect(ask()).resolves.toMatchObject({ status: "cancelled" });
      expect(bodies).toHaveLength(2);
      await expect(kept(dm)).resolves.toBe(0);
      await expect(said()).resolves.toStrictEqual([]);
    }, 60_000);

    it("keeps nothing when the message that asked for it is deleted meanwhile", async () => {
      const { actor, ask, dm, said } = await setup("deleted");
      const edits = new PostgresMessageEdits(pool, server.chat, (ended) => {
        server.replies.archived(ended);
      });
      steps = [
        () => makes(),
        async () => {
          const { rows } = await pool.query<{ id: string }>(
            "SELECT id FROM messages WHERE conversation_id = $1 AND author_kind = 'person'",
            [dm]
          );
          await edits.delete(
            actor,
            { messageId: rows[0]?.id ?? "" },
            Date.now()
          );
          return says("The plan");
        },
      ];
      await expect(ask()).resolves.toMatchObject({ status: "cancelled" });
      await expect(kept(dm)).resolves.toBe(0);
      await expect(said()).resolves.toStrictEqual([]);
    }, 60_000);

    it("keeps nothing when a note it was written with is deleted meanwhile", async () => {
      const { actor, agent, ask, dm, said } = await setup("forgetful");
      const first = await ask(dm, "We launch on Monday");
      const memory = {
        id: "note-forgotten-meanwhile",
        text: "The launch is on Monday",
      };
      // Kept as an approved proposal keeps it.
      const c = await pool.connect();
      try {
        await keepMemory(
          c,
          {
            agentId: agent.id,
            conversationId: dm,
            id: memory.id,
            replyId: first.id,
            requestedBy: actor,
          },
          memory.text,
          Date.now()
        );
      } finally {
        c.release();
      }
      bodies = [];
      steps = [
        () => makes(),
        async () => {
          await new AgentMemories(pool).remove(actor, memory.id);
          return says("The plan");
        },
      ];
      await expect(ask()).resolves.toMatchObject({
        reason: "revoked",
        status: "refused",
      });
      // The file was being written with the note in front of the agent.
      expect(bodies).toHaveLength(2);
      expect(JSON.stringify(bodies[1]?.input)).toContain(memory.text);
      await expect(kept(dm)).resolves.toBe(0);
      const answers = await said();
      expect(answers.map(({ text }) => text)).toStrictEqual(["Done."]);
    }, 60_000);

    it("keeps nothing when who asked is taken out of the channel meanwhile", async () => {
      const { actor, ask, said } = await setup("removed");
      const room = await new PostgresChannels(pool, server.chat).createChannel(
        { id: owner },
        { name: "removed", people: [actor] }
      );
      steps = [
        () => makes(),
        async () => {
          await server.chat.setChannelPeople(
            { id: owner },
            { id: room, people: [await newcomer()] }
          );
          return says("The plan");
        },
      ];
      const reply = await ask(room, "@removed write the plan");
      expect(reply.status).not.toBe("done");
      expect(bodies).toHaveLength(2);
      await expect(kept(room)).resolves.toBe(0);
      await expect(said(room, owner)).resolves.toStrictEqual([]);
    }, 60_000);

    it("is not made twice by a server that stops while it writes, or by another attempt", async () => {
      const { actor, ask, dm, said, settle } = await setup("restart");
      let stopping: Promise<void> | undefined;
      steps = [
        () => makes(),
        () => {
          stopping = server.replies.stop();
          return says("The plan");
        },
      ];
      const reply = await ask();
      await stopping;
      expect(reply.status).toBe("running");
      await expect(kept(dm)).resolves.toBe(0);
      await start();
      await settle();
      expect(bodies).toHaveLength(2);
      await expect(kept(dm)).resolves.toBe(0);

      // Another attempt only answers: it is offered no tool, this one included.
      await server.replies.retry(actor, reply.id);
      await settle();
      expect(bodies).toHaveLength(3);
      expect(names(bodies[2])).not.toContain(FILE_TOOL);
      const last = await said();
      expect(last.at(-1)).toMatchObject({ text: "Done." });
      expect(last.at(-1)?.attachments).toBeUndefined();
    }, 60_000);

    it("still gives what was written when the file can't be made", async () => {
      const { ask, dm, said } = await setup("failing");
      steps = [() => makes({ format: "xlsx" }), () => says('""')];
      await expect(ask()).resolves.toMatchObject({ status: "done" });
      expect(failures).toHaveLength(1);
      await expect(kept(dm)).resolves.toBe(0);
      const [answer] = await said();
      expect(answer?.text).toBe(
        `${L("core.postgresMadeFiles.failed")}\n\n\`\`\`\n""\n\`\`\``
      );
    }, 60_000);

    it("makes neither of two asked for at once, then the one asked for alone", async () => {
      const { ask, dm } = await setup("two-at-once");
      steps = [both, () => makes(), () => says("# The plan")];
      await expect(ask()).resolves.toMatchObject({ status: "done" });
      expect(JSON.stringify(bodies[1]?.input)).toContain("one_at_a_time");
      await expect(kept(dm)).resolves.toBe(1);

      // It is told so once in an answer. Then whoever asked is.
      const again = await setup("two-at-once-again");
      steps = [both, both];
      await expect(again.ask()).resolves.toMatchObject({ status: "done" });
      const [told] = await again.said();
      expect(told?.text).toBe(
        `${L("shared.toolApprovals.noFile")} ${L("shared.toolApprovals.notMadeTogether")}`
      );
      expect(bodies).toHaveLength(2);
      await expect(kept(again.dm)).resolves.toBe(0);
    }, 60_000);

    it.each([
      ["a format of its own", () => makes({ format: "exe" })],
      ["a path besides the name", () => makes({ path: "/etc" })],
    ])(
      "makes no file when it is asked for %s, and the one it is asked for right after",
      async (_what, call) => {
        serial += 1;
        const { ask, dm, said } = await setup(`refused-${serial}`);
        // Told once: the second time, whoever asked is.
        steps = [call, call];
        await expect(ask()).resolves.toMatchObject({ status: "done" });
        expect(bodies).toHaveLength(2);
        expect(JSON.stringify(bodies[1]?.input)).toContain("not_available");
        const [told] = await said();
        expect(told?.text).toBe(
          `${L("shared.toolApprovals.noFile")} ${L("shared.toolApprovals.notMadeUnclear")}`
        );
        await expect(kept(dm)).resolves.toBe(0);

        steps = [call, () => makes(), () => says("# The plan")];
        await expect(ask()).resolves.toMatchObject({ status: "done" });
        await expect(kept(dm)).resolves.toBe(1);
        const all = await said();
        expect(all.at(-1)?.text).toBe("Here is the plan.");
      },
      60_000
    );

    it("is offered nothing while it writes, and calls nothing there", async () => {
      const { ask, dm } = await setup("nested");
      steps = [() => makes(), () => makes()];
      await expect(ask()).resolves.toMatchObject({
        reason: "empty",
        status: "failed",
      });
      await expect(kept(dm)).resolves.toBe(0);
    }, 60_000);
  }
);
