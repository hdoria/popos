// The Android app's own core (mobile/android/src/core), for a test that puts it
// against a real server. Its files follow the app's tsconfig, looser than this
// one, so they are loaded by path and only what the tests use is named here.
import path from "node:path";

const CORE = path.join(import.meta.dirname, "../../mobile/android/src/core");

type Values = Record<string, unknown>;
interface Decoder<T> {
  decode: (json: unknown) => T;
}

export interface PhoneConnection {
  access: Record<string, string>;
  id: string;
  name: string;
  reads: number;
  writes: number;
}
export interface PhoneConnections {
  callback: string;
  find: (id: string) => PhoneConnection | null;
  list: PhoneConnection[];
  signedIn: string[];
}
export type PhoneOutcome =
  | { kind: "connected" }
  | { kind: "needsApp" }
  | { kind: "page"; page: string; signIn: string };
type SignInEnd =
  | { kind: "connected"; name: string }
  | { kind: "inDoubt" }
  | { kind: "refused"; why: string };
type Target =
  | { connection: PhoneConnection; entry: null; kind: "again" }
  | { kind: "address" };

export interface PhoneLink {
  call: ((method: string, params?: Values) => Promise<unknown>) &
    (<T>(method: string, type: Decoder<T>) => Promise<T>) &
    (<T>(
      method: string,
      params: Values,
      type: Decoder<T> | ((json: unknown) => T)
    ) => Promise<T>);
  finishSignIn: (back: object, language: string) => Promise<SignInEnd>;
  incoming: (
    hear: (incoming: { event?: { kind: string }; kind: string }) => void
  ) => () => void;
  stop: () => void;
}

export interface PhoneApp {
  Connections: Decoder<PhoneConnections>;
  ConnectionTool: {
    list: (json: unknown) => { name: string; reads: boolean }[];
  };
  connectOutcome: (json: unknown) => PhoneOutcome;
  connectParams: (target: Target, typed: Record<string, string>) => Values;
  Link: (new (origin: string, key: string) => PhoneLink) & {
    Failure: { Refused: new (why: string) => Error };
  };
  Pairing: {
    join: (origin: string, invite: string, name: string) => Promise<string>;
    redeem: (origin: string, code: string, name: string) => Promise<string>;
  };
  SignInReturn: { parse: (link: string) => object | null };
}

const isPhoneApp = (v: object): v is PhoneApp =>
  [
    "Connections",
    "ConnectionTool",
    "connectOutcome",
    "connectParams",
    "Link",
    "Pairing",
    "SignInReturn",
  ].every((name) => name in v);

export async function phoneApp(): Promise<PhoneApp> {
  const parts = await Promise.all(
    ["Connections.ts", "Link.ts", "Pairing.ts"].map(
      async (file): Promise<object> => {
        const part: unknown = await import(path.join(CORE, file));
        return typeof part === "object" && part !== null ? part : {};
      }
    )
  );
  const app: object = Object.fromEntries(
    parts.flatMap((part): [string, unknown][] => Object.entries(part))
  );
  if (!isPhoneApp(app)) {
    throw new Error("The Android app's core has other names now");
  }
  return app;
}
