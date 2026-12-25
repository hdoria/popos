// Finishes a service's sign-in with this computer's key (src/shared/sign-in-return.ts): the browser that came back from
// the service is not signed in to the server, and this app is. Nothing here knows Electron, so a test can finish one on
// a real server.
import { signInReturnAddress } from "../shared/sign-in-return";
import type { SignInReturn } from "../shared/sign-in-return";

// The server talks to the service meanwhile: it trades the code and asks for the tools.
const TIMEOUT = 60_000;

// `refused`: why, in the server's words. In doubt: nothing says whether the service was connected.
export type Finished = "connected" | "in-doubt" | { refused: string };

const field = (answer: unknown, name: string): unknown =>
  typeof answer === "object" && answer !== null
    ? Reflect.get(answer, name)
    : undefined;

export async function finishSignIn(
  back: SignInReturn,
  key: string,
  lang: string,
  fetcher: typeof fetch = fetch
): Promise<Finished> {
  try {
    const answer = await fetcher(signInReturnAddress(back), {
      headers: {
        accept: "application/json",
        "accept-language": lang,
        cookie: `tucano=${key}`,
      },
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT),
    });
    const said: unknown = await answer.json();
    if (answer.ok) {
      return typeof field(said, "name") === "string" ? "connected" : "in-doubt";
    }
    const refused = field(said, "error");
    return typeof refused === "string" ? { refused } : "in-doubt";
  } catch {
    return "in-doubt";
  }
}
