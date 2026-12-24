// POST /sign-out: the key a request came with stops opening this installation.
// The desktop app asks for it when its person forgets the server
// (src/main/sign-out.ts), so no working key stays on the server with nobody
// left to use it.
//
// It takes no name of a device, so it can end only the one that asks, the same
// way as disconnecting it from the list (docs/postgres-devices.md).
import type { IncomingMessage, ServerResponse } from "node:http";

import type { PostgresDevices } from "../core/postgres/devices";
import { BASE_HEADERS, sameOrigin } from "./guard";
import type { PostgresChatPages } from "./postgres-chat";

export const SIGN_OUT = "/sign-out";

export interface SigningOut {
  device: string | undefined;
  personId: string;
  req: IncomingMessage;
  res: ServerResponse;
}

const answer = (
  res: ServerResponse,
  status: number,
  headers: Record<string, string> = {}
): void => {
  res.writeHead(status, { ...BASE_HEADERS, ...headers }).end();
};

export class SignOut {
  readonly #devices: Pick<PostgresDevices, "remove">;
  readonly #pages: Pick<PostgresChatPages, "closeDevice">;

  constructor(
    devices: Pick<PostgresDevices, "remove">,
    pages: Pick<PostgresChatPages, "closeDevice">
  ) {
    this.#devices = devices;
    this.#pages = pages;
  }

  async handle({ device, personId, req, res }: SigningOut): Promise<void> {
    if (req.method !== "POST") {
      answer(res, 405, { allow: "POST" });
      return;
    }
    // Another site's page can make a browser ask, with the person's cookie.
    if (!sameOrigin(req)) {
      answer(res, 403);
      return;
    }
    if (device === undefined) {
      answer(res, 400);
      return;
    }
    // Nothing left to remove: another request ended this key first. The answer
    // is the same, since the key opens nothing either way.
    await this.#devices.remove(personId, device, Date.now(), device);
    answer(res, 204, { "cache-control": "no-store" });
    this.#pages.closeDevice(personId, device);
  }
}
