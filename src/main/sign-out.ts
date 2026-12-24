// Forgetting a server ends this computer's key there too
// (src/server/sign-out.ts). Nothing here knows Electron, so a test can sign out
// of a real server.
const TIMEOUT = 10_000;

// Whether the server said this key opens nothing any more: it ended the key
// now (204), or already knew no such key (401). Any other answer leaves it in
// doubt: an older server has no such address, and a network's own sign-in page
// answers for every address.
export async function signOut(
  origin: string,
  key: string,
  fetcher: typeof fetch = fetch,
  timeout = TIMEOUT
): Promise<boolean> {
  try {
    const { status } = await fetcher(`${origin}/sign-out`, {
      headers: { cookie: `tucano=${key}` },
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(timeout),
    });
    return status === 204 || status === 401;
  } catch {
    return false;
  }
}
