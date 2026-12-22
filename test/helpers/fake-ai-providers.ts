// Loaded with `node --import` into a server a test starts
// (test/postgres-web-ai-providers-ui.test.ts), never into a real one. The
// server goes out to its AI providers through fetch, and here fetch answers for
// Anthropic and Gemini itself, so nothing leaves the machine. It takes only the
// fixture keys, and refuses any other address that isn't this machine's.
const KEYS: Record<string, readonly string[]> = {
  "api.anthropic.com": [
    "fixture-anthropic-one-AA11",
    "fixture-anthropic-two-BB22",
  ],
  "generativelanguage.googleapis.com": ["fixture-gemini-only-CC33"],
};
const local = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//u;
const original = globalThis.fetch;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null;

// The text of the last turn: words alone, or the last of its parts.
const lastText = (turns: unknown): string => {
  const last: unknown = Array.isArray(turns) ? turns.at(-1) : undefined;
  const content = isRecord(last) ? last.content : undefined;
  const part: unknown = Array.isArray(content) ? content.at(-1) : undefined;
  const text = isRecord(part) ? part.text : content;
  if (typeof text !== "string") {
    throw new TypeError("Not a request the server should send");
  }
  return text;
};

const claude = (body: Record<string, unknown>): Response => {
  const text = `Claude (${String(body.model)}) leu: ${lastText(body.messages)}`;
  return Response.json({
    content: [{ text, type: "text" }],
    stop_reason: "end_turn",
    usage: { input_tokens: 20, output_tokens: 5 },
  });
};

const gemini = (body: Record<string, unknown>): Response => {
  const text = `Gemini (${String(body.model)}) leu: ${lastText(body.input)}`;
  return Response.json({
    status: "completed",
    steps: [{ content: [{ text, type: "text" }], type: "model_output" }],
    usage: { total_tokens: 30 },
  });
};

const ANSWERS: Record<string, (body: Record<string, unknown>) => Response> = {
  "/v1/messages": claude,
  "/v1beta/interactions": gemini,
};

globalThis.fetch = async (input, init = {}) => {
  const address = input instanceof Request ? input.url : String(input);
  if (local.test(address)) {
    return await original(input, init);
  }
  const { hostname, pathname, search } = new URL(address);
  const taken = KEYS[hostname];
  if (taken === undefined || search !== "" || init.redirect !== "error") {
    throw new Error("This test server reaches no one outside this machine");
  }
  const headers = new Headers(init.headers);
  const key = headers.get("x-api-key") ?? headers.get("x-goog-api-key") ?? "";
  if (!taken.includes(key)) {
    // What a provider may say back, which no one should ever read here.
    return Response.json({ error: `bad key ${key}` }, { status: 401 });
  }
  if (init.method === "GET" && pathname.endsWith("/models")) {
    return Response.json({ data: [] });
  }
  const answer = ANSWERS[pathname];
  if (init.method !== "POST" || answer === undefined) {
    throw new Error("Not a request the server should send");
  }
  const body: unknown =
    typeof init.body === "string" ? JSON.parse(init.body) : undefined;
  return answer(isRecord(body) ? body : {});
};
process.stdout.write(
  "[test] simulated AI providers: nothing leaves this machine\n"
);
