// The camera and the microphone of a call (src/renderer/src/call-media.ts) over
// a LiveKit client of the test's own, for what a real one does too rarely to
// wait for: it takes every track out and publishes it again when it reconnects.
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { MediaNews } from "../src/renderer/src/call-media";
import { latch } from "./helpers/latch";

class Track {
  isMuted = false;
  stopped = false;
  sender: { transport: { state: string } } | undefined;
  restarted: (() => void) | undefined;
  on(_event: string, listener: () => void): void {
    this.restarted = listener;
  }
  readonly mediaStreamTrack = {
    stop: (): void => {
      this.stopped = true;
    },
  };
  async mute(): Promise<void> {
    await Promise.resolve();
    this.isMuted = true;
    this.stopped = true;
  }
  async unmute(): Promise<void> {
    await Promise.resolve();
    this.isMuted = false;
    this.stopped = false;
  }
  stop(): void {
    this.stopped = true;
  }
}

const made: Track[] = [];
type Listener = (news?: { track: Track }) => void;
const heard = new Map<string, Listener[]>();
const says = (event: string, news?: { track: Track }): void => {
  for (const listener of heard.get(event) ?? []) {
    listener(news);
  }
};
// What LiveKit has in the call.
let sent: Track[] = [];
let opening: Promise<void> = Promise.resolve();
let publishing: () => Promise<void>;

// oxlint-disable-next-line vitest/prefer-import-in-mock -- its types would ask for the whole client
vi.mock("livekit-client", () => {
  const names = { get: (_: object, name: string) => name };
  return {
    LogLevel: { error: 4 },
    // oxlint-disable-next-line eslint/prefer-arrow-callback -- made with `new`, which an arrow refuses
    Room: vi.fn<() => object>(function room() {
      return {
        canPlaybackAudio: true,
        connect: async () => {
          await Promise.resolve();
        },
        disconnect: async () => {
          await Promise.resolve();
          says("Disconnected");
        },
        localParticipant: {
          createTracks: async () => {
            await opening;
            const track = new Track();
            made.push(track);
            return [track];
          },
          identity: "u:me",
          isSpeaking: false,
          getTrackPublications: () => sent.map((track) => ({ track })),
          publishTrack: async (track: Track) => {
            await publishing();
            sent.push(track);
          },
          unpublishTrack: async (track: Track) => {
            await Promise.resolve();
            sent = sent.filter((one) => one !== track);
            track.stop();
          },
        },
        on: (event: string, listener: Listener) => {
          heard.set(event, [...(heard.get(event) ?? []), listener]);
        },
        remoteParticipants: new Map(),
      };
    }),
    RoomEvent: new Proxy({}, names),
    Track: { Kind: { Audio: "audio" }, Source: {} },
    TrackEvent: new Proxy({}, names),
    setLogLevel: () => {},
  };
});

const { openMedia } = await import("../src/renderer/src/call-media");

const WANTS = { camera: true, microphone: true };
let news: MediaNews | undefined;
let dropped: string[] = [];
const come = async () =>
  await openMedia(
    "https://popos.test/calls/a/b",
    WANTS,
    (now) => {
      news = now;
    },
    (kind) => {
      dropped.push(kind);
    }
  );
const mine = () => news?.seats.get("me");

describe("the devices of a call", () => {
  beforeEach(() => {
    made.length = 0;
    sent = [];
    dropped = [];
    heard.clear();
    opening = Promise.resolve();
    publishing = async () => {
      await Promise.resolve();
    };
  });

  it("has one microphone, whatever LiveKit is doing with it", async () => {
    const media = await come();
    await media.turn("microphone", true);
    expect(mine()?.muted).toBeFalsy();
    // Between taking it out and publishing it again.
    says("Reconnecting");
    const before = sent;
    sent = [];
    says("LocalTrackUnpublished");
    expect(mine()?.muted).toBeFalsy();
    await media.turn("microphone", true);
    expect(made).toHaveLength(1);
    sent = before;
    says("Reconnected");
    await media.turn("microphone", false);
    expect(dropped).toStrictEqual([]);
    expect(mine()?.muted).toBeTruthy();
    expect(made.every((track) => track.isMuted)).toBeTruthy();
  });

  it("turns off a device that didn't open again, and opens another when asked", async () => {
    const media = await come();
    await media.turn("microphone", true);
    await media.turn("camera", true);
    const [microphone, camera] = made;
    says("Reconnecting");
    sent = sent.filter((one) => one === camera);
    says("Reconnected");
    await vi.waitFor(() => {
      expect(dropped).toStrictEqual(["microphone"]);
    });
    expect(mine()).toMatchObject({ muted: true, picture: camera });
    expect(microphone?.stopped).toBeTruthy();
    await media.turn("microphone", true);
    expect(mine()?.muted).toBeFalsy();
    expect(sent).toStrictEqual([camera, made[2]]);
    // The first one opened after all: two would be heard, and one never muted.
    if (microphone) {
      sent.push(microphone);
      says("LocalTrackPublished", { track: microphone });
    }
    await vi.waitFor(() => {
      expect(sent).toStrictEqual([camera, made[2]]);
    });
  });

  it("turns off a device that LiveKit still has on a closed connection", async () => {
    const media = await come();
    await media.turn("microphone", true);
    const [microphone] = made;
    if (microphone) {
      microphone.sender = { transport: { state: "closed" } };
    }
    says("Reconnected");
    await vi.waitFor(() => {
      expect(dropped).toStrictEqual(["microphone"]);
    });
    expect(mine()?.muted).toBeTruthy();
  });

  it("stops a camera that opened again by itself after it was turned off", async () => {
    const media = await come();
    await media.turn("camera", true);
    await media.turn("camera", false);
    const [camera] = made;
    if (camera) {
      camera.stopped = false;
      camera.restarted?.();
    }
    await vi.waitFor(() => {
      expect(camera?.stopped).toBeTruthy();
    });
  });

  it("stops a camera that opened again after it was turned off", async () => {
    const media = await come();
    await media.turn("camera", true);
    says("Reconnecting");
    await media.turn("camera", false);
    const [camera] = made;
    if (camera) {
      camera.stopped = false;
    }
    says("Reconnected");
    await vi.waitFor(() => {
      expect(camera?.stopped).toBeTruthy();
    });
    expect(dropped).toStrictEqual([]);
  });

  it("ends as it was asked last, however slow the device", async () => {
    const allowed = latch();
    opening = allowed.opened;
    const media = await come();
    const asked = [media.turn("camera", true), media.turn("camera", false)];
    allowed.open();
    await Promise.all(asked);
    expect(mine()?.picture).toBeUndefined();
    expect(made).toHaveLength(1);
    expect(made[0]?.isMuted).toBeTruthy();
    await media.turn("camera", true);
    expect(mine()?.picture).toBe(made[0]);
  });

  it("stops a device that opens after the call was left", async () => {
    const allowed = latch();
    opening = allowed.opened;
    const media = await come();
    const asked = media.turn("camera", true);
    media.leave();
    allowed.open();
    await asked;
    expect(made).toHaveLength(1);
    expect(made[0]?.stopped).toBeTruthy();
  });

  it("says that a device worked and didn't reach the call, and lets go of it", async () => {
    publishing = async () => {
      await Promise.reject(new Error("engine not connected"));
    };
    const media = await come();
    await expect(media.turn("microphone", true)).rejects.toMatchObject({
      name: "NetworkError",
    });
    expect(made[0]?.stopped).toBeTruthy();
    expect(mine()?.muted).toBeTruthy();
    publishing = async () => {
      await Promise.resolve();
    };
    await media.turn("microphone", true);
    expect(mine()?.muted).toBeFalsy();
  });
});
