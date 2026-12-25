// Loaded with `node --import` after fake-openai.mjs into the server of
// test/postgres-web-agents-ui.test.ts: an answer asked for in parts goes with
// its text in two, then the response. One that says "palavra por palavra"
// waits in the middle until the test releases it.
import { existsSync } from "node:fs";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const records = (v: unknown): Record<string, unknown>[] =>
  Array.isArray(v) ? v.filter(isRecord) : [];

const event = (type: string, body: Record<string, unknown>): string =>
  `event: ${type}\ndata: ${JSON.stringify({ ...body, type })}\n\n`;

const released = (): boolean =>
  existsSync(path.join(process.env.TUCANO_DATA ?? "", "allow-reply"));

async function* parts(
  response: Record<string, unknown>,
  signal: AbortSignal | undefined
): AsyncGenerator<string> {
  const text = records(response.output)
    .flatMap((item) => records(item.content))
    .map((part) => String(part.text))
    .join("");
  const half = Math.ceil(text.length / 2);
  const type = "response.output_text.delta";
  if (text !== "") {
    yield event(type, { delta: text.slice(0, half) });
    while (/palavra por palavra/iu.test(text) && !released()) {
      // oxlint-disable-next-line no-await-in-loop -- waits for the test
      await pause(50, undefined, { signal });
    }
    yield event(type, { delta: text.slice(half) });
  }
  yield event(`response.${String(response.status)}`, { response });
}

const others = globalThis.fetch;

globalThis.fetch = async (input, init) => {
  const answered = await others(input, init);
  const asked: unknown =
    typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
  if (!isRecord(asked) || asked.stream !== true) {
    return answered;
  }
  const response: unknown = await answered.json();
  if (!isRecord(response)) {
    throw new Error("not a response");
  }
  const events = parts(response, init?.signal ?? undefined);
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    cancel: async () => {
      await events.return(undefined);
    },
    pull: async (to) => {
      const next = await events.next();
      if (next.done === true) {
        to.close();
      } else {
        to.enqueue(encoder.encode(next.value));
      }
    },
  });
  return new Response(body, {
    headers: { "content-type": "text/event-stream" },
  });
};
