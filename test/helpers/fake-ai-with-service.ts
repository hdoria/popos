// Loaded with `node --import` into a server a test starts
// (test/postgres-web-connector-use-ui.test.ts), never into a real one. The
// server goes out to OpenAI through fetch, and here fetch answers in its place
// as a model that uses a connected service, so nothing leaves the machine. It
// takes only the fixture key and refuses any address that isn't this machine's.
export const KEY = "Bearer fixture-only-not-a-key";
const local = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//u;
const original = globalThis.fetch;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null;

const say = (text: string): Response =>
  Response.json({
    output: [
      {
        content: [{ text, type: "output_text" }],
        role: "assistant",
        type: "message",
      },
    ],
    status: "completed",
  });
const calling = (
  name: string,
  round: number,
  args: Record<string, string>
): Response =>
  Response.json({
    output: [
      {
        arguments: JSON.stringify({ service: "Tarefas", ...args }),
        call_id: `call_${round}`,
        name,
        type: "function_call",
      },
    ],
    status: "completed",
  });

const search = JSON.stringify({ texto: "contrato" });
const issue = JSON.stringify({
  prazo: "2030-03-14",
  projeto: "Contratos",
  responsavel: "bruno@example.com",
  titulo: "Revisar o contrato de exemplo",
});

// What it does next, by what it was asked and what came back so far.
const answer = (asked: string, results: string[]): Response => {
  const round = results.length;
  if (round === 0) {
    return calling("service_tools", round, { query: "" });
  }
  if (round === 1) {
    return calling("service_read", round, {
      arguments: search,
      tool: "search_issues",
    });
  }
  if (asked.includes("Crie")) {
    return calling("service_propose", round, {
      arguments: issue,
      tool: "create_issue",
    });
  }
  const last: unknown = JSON.parse(results.at(-1) ?? "{}");
  return say(`Encontrei: ${isRecord(last) ? String(last.said) : ""}`);
};

globalThis.fetch = async (input, init = {}) => {
  const address = input instanceof Request ? input.url : String(input);
  if (local.test(address)) {
    return await original(input, init);
  }
  const body: unknown =
    typeof init.body === "string" ? JSON.parse(init.body) : undefined;
  if (
    address !== "https://api.openai.com/v1/responses" ||
    new Headers(init.headers).get("authorization") !== KEY ||
    !isRecord(body) ||
    !Array.isArray(body.input)
  ) {
    throw new Error("This test server reaches no one outside this machine");
  }
  const turns = body.input.filter(isRecord);
  const results = turns
    .filter((t) => t.type === "function_call_output")
    .map((t) => String(t.output));
  const asked = turns.findLast((t) => t.role === "user")?.content;
  return Array.isArray(body.tools)
    ? answer(String(asked), results)
    : say("Resumo de exemplo");
};
process.stdout.write("[test] simulated AI: nothing leaves this machine\n");
