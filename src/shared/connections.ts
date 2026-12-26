// The outside services an installation on PostgreSQL connects for its agents
// (docs/adr/0011): what the page asks for, what it is shown, and the limits
// both sides keep. Nothing here carries a secret back to the page.
import type { DestinationRules } from "./destinations";

export const CONNECTION_AUTH = ["none", "token", "oauth"] as const;
export type ConnectionAuth = (typeof CONNECTION_AUTH)[number];
export const isConnectionAuth = (v: unknown): v is ConnectionAuth =>
  CONNECTION_AUTH.some((a) => a === v);

// No level kept: no access.
export const CONNECTION_LEVELS = ["read", "write"] as const;
export type KeptLevel = (typeof CONNECTION_LEVELS)[number];
export type ConnectionLevel = KeptLevel | "none";
export const isConnectionLevel = (v: unknown): v is ConnectionLevel =>
  v === "none" || CONNECTION_LEVELS.some((l) => l === v);

export const CONNECTION_LIMITS = {
  appId: 300,
  connections: 50,
  field: 300,
  name: 60,
  secret: 8000,
  url: 2000,
} as const;

// review: a restored copy, until an administrator checks it. signin: the
// service ended the sign-in. unreadable: sealed under another server key.
export type ConnectionState = "ready" | "review" | "signin" | "unreadable";

export interface ConnectionView {
  id: string;
  name: string;
  // Where it is, without the path, which may carry a secret.
  origin: string;
  // The catalog's entry it came from, for its logo.
  catalog?: string;
  auth: ConnectionAuth;
  state: ConnectionState;
  checkedAt: number;
  reads: number;
  writes: number;
  // Tools the service offers that were not kept, at least: malformed or past
  // a limit.
  leftOut: number;
  access: { agentId: string; level: KeptLevel }[];
  // Where it goes, itself or to renew its sign-in, that the team's list leaves
  // out: agents can't use it.
  blocked?: string[];
}
export interface ConnectionsView {
  connections: ConnectionView[];
  // Where agents may reach outside this installation.
  destinations: DestinationRules;
  // Where a service sends the person back to, for an app of the company's own.
  callback: string;
  // The sign-ins at a service's page this person finished a moment ago.
  signedIn: string[];
  // And those that ended with a no, the service's or this server's.
  refused: string[];
}
export interface ConnectionTool {
  name: string;
  description: string;
  reads: boolean;
}

export interface ConnectionApp {
  clientId: string;
  clientSecret?: string;
}
// id: connected. page: the service's own page, where the person signs in;
// signIn names it in ConnectionsView.signedIn once done, or in refused.
// needsApp: it only signs in an app registered with it ahead of time.
export type ConnectOutcome =
  | { id: string }
  | { page: string; signIn: string }
  | { needsApp: true };
