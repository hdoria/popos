// What a signed-in page's own device is told of while the app is closed
// (docs/postgres-push.md): webPush and setWebPush, for the device the request
// came with and no other, whatever the params say.
import type { Pool } from "pg";

import { PostgresPush } from "../core/postgres/push";
import { PostgresPushDevices } from "../core/postgres/push-devices";
import type { Subscribed } from "../core/postgres/push-devices";
import { Refusal } from "../core/postgres/refusal";
import { areKeys } from "../core/web-push/encrypt";
import { isPushService, pushSender } from "../core/web-push/send";
import { PushIdentity } from "../core/web-push/vapid";
import { isLang, L } from "../shared/lang";
import type { Method, Params, Result } from "../shared/rpc";
import { limitError, paramsError } from "../shared/rpc-shapes";
import { openSite } from "./open-site";
import type { PostgresChatPages } from "./postgres-chat";

type PushMethod = Method & ("setWebPush" | "webPush");

export interface Push {
  arrived: PostgresPush["arrived"];
  devices: PostgresPushDevices;
  // Everything that arrived until now has left, or waits to be tried again.
  idle: () => Promise<void>;
  publicKey: string;
  stop: () => Promise<void>;
}

// Never an address, a key or a person: only that a service said no.
const log = (line: string): void => {
  // oxlint-disable-next-line no-console -- the server's log is its output
  console.error(line);
};

export function startPush(
  pool: Pool,
  o: {
    brand: string;
    installationId: string;
    key: Buffer;
    // What reaches the push services: only a test has another.
    request?: typeof fetch;
    // The address people open, or where it listens when nobody said it.
    site: string;
  }
): Push {
  const identity = new PushIdentity(o.key, o.installationId, openSite(o.site));
  const devices = new PostgresPushDevices(pool);
  const push = new PostgresPush(devices, {
    brand: o.brand,
    log,
    send: pushSender(identity, o.request),
  });
  return {
    arrived: (arrival) => {
      push.arrived(arrival);
    },
    devices,
    idle: async () => {
      await push.idle();
    },
    publicKey: identity.publicKey,
    stop: async () => {
      await push.stop();
    },
  };
}

// The browser's word for where it is told, checked before it is kept: the
// server will write to that address.
function subscribed(p: Params<"setWebPush">): Subscribed {
  const { auth = "", endpoint = "", lang, level, p256dh = "" } = p;
  if (
    level === "off" ||
    !isLang(lang) ||
    !isPushService(endpoint) ||
    !areKeys({ auth, p256dh })
  ) {
    throw new Refusal(L("server.postgresPush.notThisBrowser"));
  }
  return { auth, endpoint, lang, level, p256dh };
}

export function servePush(
  pages: Pick<PostgresChatPages, "register">,
  { devices, publicKey }: Pick<Push, "devices" | "publicKey">
): void {
  const on = <M extends PushMethod>(
    method: M,
    answer: (
      me: { device: string | undefined; personId: string },
      params: Params<M>,
      now: number
    ) => Promise<Result<M>>
  ): void => {
    pages.register(method, async ({ device, now, params, person }) => {
      const wrong = paramsError(method, params) ?? limitError(method, params);
      if (wrong !== undefined) {
        throw new Refusal(wrong);
      }
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- its shape was just checked
      const checked = (params ?? {}) as Params<M>;
      return await answer({ device, personId: person.id }, checked, now);
    });
  };

  on("webPush", async (me) => ({ level: await devices.level(me), publicKey }));
  on("setWebPush", async (me, params, now) => {
    if (params.level === "off") {
      await devices.clear(me);
      return;
    }
    if (!(await devices.set(me, subscribed(params), now))) {
      throw new Refusal(L("core.index.thatDeviceWasAlreadyDisconnected"));
    }
  });
}
