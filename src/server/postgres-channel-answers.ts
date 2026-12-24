// Choosing who answers in a channel when a message mentions no one, as a signed-in page calls it on PostgreSQL. The
// params are checked at the door; who may choose, and which agent, is decided in the database (PostgresChannels), from
// the signed-in person's id alone.
import type { PostgresChannels } from "../core/postgres/channels";
import { Refusal } from "../core/postgres/refusal";
import type { Params } from "../shared/rpc";
import { limitError, paramsError } from "../shared/rpc-shapes";
import type { PostgresChatPages } from "./postgres-chat";

const METHOD = "setChannelAnswers";

function check(params: unknown): asserts params is Params<typeof METHOD> {
  const wrong = paramsError(METHOD, params) ?? limitError(METHOD, params);
  if (wrong !== undefined) {
    throw new Refusal(wrong);
  }
}

export function serveChannelAnswers(
  pages: PostgresChatPages,
  channels: PostgresChannels
): void {
  pages.register(METHOD, async ({ person, params }) => {
    check(params);
    const { id, answers, agentId } = params;
    await channels.setChannelAnswers(person, { agentId, answers, id });
  });
}
