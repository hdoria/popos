// Loaded with `node --import` into a server a test starts
// (test/postgres-web-made-files-ui.test.ts), never into a real one. The server
// goes out to OpenAI through fetch, and here fetch answers in its place as a
// model that makes the file it is asked for, so nothing leaves the machine. It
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

const PLAN = `# Plano de exemplo

O **pomar** abre em março, com três canteiros e uma horta.

- Comprar as mudas
- Preparar a terra

| Etapa | Mês |
| --- | --- |
| Plantio | março |
| Colheita | julho |
`;
const TABLE = "Etapa,Mudas\nPlantio,120\nColheita,96\n";

const make = (name: string, format: string): Response =>
  Response.json({
    output: [
      {
        arguments: JSON.stringify({
          format,
          message: "Pronto. Reuni o que combinamos aqui.",
          name,
        }),
        call_id: `call_${format}`,
        name: "make_file",
        type: "function_call",
      },
    ],
    status: "completed",
  });

// A script that leaves two files on its computer, to go with the answer.
const runs = (): Response =>
  Response.json({
    output: [
      {
        arguments: JSON.stringify({
          attach: ["Vendas por cidade.png", "Vendas por cidade.csv"],
          script: "python3 somar.py",
        }),
        call_id: "call_run",
        name: "run_code",
        type: "function_call",
      },
    ],
    status: "completed",
  });

// What it was asked for, and in the next round what goes in it.
const answer = (asked: string, writing: boolean): Response => {
  if (asked.includes("Some as vendas")) {
    return writing ? say("Somei. O gráfico e a tabela estão aqui.") : runs();
  }
  const sheet = asked.includes("planilha");
  if (writing) {
    return say(sheet ? TABLE : PLAN);
  }
  if (sheet) {
    return make("Mudas por etapa", "xlsx");
  }
  return make("Plano de exemplo", asked.includes("PDF") ? "pdf" : "docx");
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
  const asked = String(turns.findLast((t) => t.role === "user")?.content);
  const writing = turns.at(-1)?.type === "function_call_output";
  return writing || Array.isArray(body.tools)
    ? answer(asked, writing)
    : say("Resumo de exemplo");
};
process.stdout.write("[test] simulated AI: nothing leaves this machine\n");
