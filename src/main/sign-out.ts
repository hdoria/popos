// Forgetting a server ends this computer's key there too
// (src/server/sign-out.ts). Nothing here knows Electron, so a test can sign out
// of a real server.
import { KEY_ENDED, SIGN_OUT } from "../shared/sign-out";

const TIMEOUT = 5000;

// Whether the server said this key opens nothing any more: it ended the key
// now, or already knew no such key. Any other answer leaves it in doubt: an
// older server has no such address, and what stands in front of a server can
// answer in its place.
export async function signOut(
  origin: string,
  key: string,
  fetcher: typeof fetch = fetch,
  timeout = TIMEOUT
): Promise<boolean> {
  try {
    const { headers } = await fetcher(`${origin}${SIGN_OUT}`, {
      headers: { cookie: `tucano=${key}` },
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(timeout),
    });
    return headers.has(KEY_ENDED);
  } catch {
    return false;
  }
}
