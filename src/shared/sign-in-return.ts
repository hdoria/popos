// Back from a service's sign-in page (docs/postgres-connectors.md), in a browser no one is signed in on. Someone who
// started in the desktop app is signed in there and not in the browser, so the browser's page hands the way back to it:
//
//   popos://sign-in-return?url=https://ana.example.com&state=…&code=…&iss=…
//
// The link opens nothing by itself. The server takes the state only from the person who started that sign-in, once, and
// the code is worth something only with what the server kept when it started.
import { basePath } from "./base-path";
import { IDENTITY } from "./identity";
import { safeOrigin } from "./server-address";

// Where a service sends a person back to after they sign in there.
export const CONNECTOR_CALLBACK = "/connectors/callback";

export interface SignInReturn {
  code: string;
  iss?: string;
  origin: string;
  state: string;
}

const HOST = "sign-in-return";
const MAX = { code: 4096, iss: 2048, state: 512 };

function carried(
  params: URLSearchParams,
  origin: string
): SignInReturn | undefined {
  const code = params.get("code") ?? "";
  const iss = params.get("iss") ?? "";
  const state = params.get("state") ?? "";
  if (code === "" || state === "") {
    return undefined;
  }
  if (
    code.length > MAX.code ||
    iss.length > MAX.iss ||
    state.length > MAX.state
  ) {
    return undefined;
  }
  return { code, origin, state, ...(iss === "" ? {} : { iss }) };
}

const query = ({ code, iss, state }: SignInReturn): URLSearchParams =>
  new URLSearchParams({ code, state, ...(iss === undefined ? {} : { iss }) });

// `address`: the server's, as people open it. None when the app can't reach it (a server in a folder of an address), or
// when the service sent nothing to finish with.
export function signInReturnLink(
  address: string,
  params: URLSearchParams
): string | undefined {
  const origin = safeOrigin(address);
  if (origin === undefined || basePath(address) !== "/") {
    return undefined;
  }
  const back = carried(params, origin);
  return back === undefined
    ? undefined
    : `${IDENTITY.scheme}://${HOST}?url=${encodeURIComponent(origin)}&${query(back).toString()}`;
}

// Any web page can have the system open one of these, so it is read strictly.
export function parseSignInReturn(link: string): SignInReturn | undefined {
  const u = URL.parse(link.trim());
  if (u?.protocol !== `${IDENTITY.scheme}:` || u.hostname !== HOST) {
    return undefined;
  }
  const address = u.searchParams.get("url") ?? "";
  const origin = safeOrigin(address);
  return origin === undefined || origin !== address
    ? undefined
    : carried(u.searchParams, origin);
}

export const signInReturnAddress = (back: SignInReturn): string =>
  `${back.origin}${CONNECTOR_CALLBACK}?${query(back).toString()}`;
