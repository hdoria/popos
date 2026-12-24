// Loaded with `node --import` after fake-openai.mjs into the server of
// test/postgres-web-agents-ui.test.ts: it writes the draft of a new agent
// itself, and leaves every other request to that one.
export const KEY = "Bearer fixture-only-not-a-key";

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null;

const DRAFT = {
  access: [
    { kind: "documents", what: "Política de férias e benefícios" },
    { kind: "wiki", what: "Perguntas frequentes do RH" },
  ],
  instructions: `Você responde dúvidas da equipe sobre férias e benefícios.

Baseie cada resposta na política da empresa e diga de onde ela veio. Se a política não tratar do assunto, diga isso e indique o RH.

Não prometa datas nem aprove pedidos.`,
  role: "Apoio de RH",
};
const others = globalThis.fetch;

globalThis.fetch = async (input, init) => {
  const body: unknown =
    typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
  if (
    !isRecord(body) ||
    typeof body.instructions !== "string" ||
    !body.instructions.startsWith("You set up an AI agent")
  ) {
    return await others(input, init);
  }
  // The description on its own: no tools, and no conversation before it.
  if (
    input !== "https://api.openai.com/v1/responses" ||
    new Headers(init?.headers).get("authorization") !== KEY ||
    body.tools !== undefined ||
    !Array.isArray(body.input) ||
    body.input.length !== 1
  ) {
    throw new Error("Not the draft request the server should send");
  }
  const text = JSON.stringify(DRAFT);
  return Response.json({
    output: [
      {
        content: [{ text, type: "output_text" }],
        role: "assistant",
        type: "message",
      },
    ],
    status: "completed",
  });
};
