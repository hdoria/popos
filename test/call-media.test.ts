// The camera and the microphone of a call (src/renderer/src/call-media.ts) over
// a LiveKit client of the test's own, for what a real one does too rarely to
// wait for: it takes every track out and publishes it again when it reconnects.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { MediaNews } from "../src/renderer/src/call-media";
import { latch } from "./helpers/latch";

// What arrives of the connection itself, more at each look: LiveKit reports on
// every microphone, even one that sends nothing.
let line = (): number | null => performance.now();
// The same of what this page sends by, when it is another connection.
let ownLine: typeof line | undefined;
const ownReport = async (): Promise<Map<string, object>> =>
  await Promise.resolve(
    new Map([["b", { bytesReceived: (ownLine ?? line)(), type: "transport" }]])
  );

class Track {
  isMuted = false;
  stopped = false;
  sender: { transport: { state: string } } | undefined;
  readonly told = new Map<string, () => void>();
  on(event: string, listener: () => void): void {
    this.told.set(event, listener);
  }
  readonly mediaStreamTrack = {
    readyState: "live",
    stop: (): void => {
      this.stopped = true;
    },
  };
  readonly getRTCStatsReport = ownReport;
  async mute(): Promise<void> {
    await Promise.resolve();
    this.isMuted = true;
    this.stopped = true;
    this.told.get("Muted")?.();
  }
  async unmute(): Promise<void> {
    await unmuting;
    this.isMuted = false;
    this.stopped = false;
  }
  stop(): void {
    this.stopped = true;
  }
}

const made: Track[] = [];
// How the screen was asked for and sent.
const screenAsked: unknown[] = [];
let choosing: () => Promise<void>;
type Told = { track: Track } | { attach: () => void; kind: string };
type Listener = (news?: Told) => void;
const heard = new Map<string, Listener[]>();
const says = (event: string, news?: Told): void => {
  for (const listener of heard.get(event) ?? []) {
    listener(news);
  }
};
// What LiveKit has in the call.
let sent: Track[] = [];
let opening: Promise<void> = Promise.resolve();
let publishing: () => Promise<void>;
let unmuting: Promise<void> = Promise.resolve();
// LiveKit says it is out only later, or never.
let saysItLeft = true;
// The browser, while it counts what arrived.
let counting: Promise<void> = Promise.resolve();
// The others in the call, and what the browser says arrived of each one's sound.
const others = new Map<string, object>();
const other = (id: string, bytes: () => number | null) => {
  const one = {
    getTrackPublication: (source: string) =>
      source === "microphone"
        ? {
            track: {
              getRTCStatsReport: async () => {
                await counting;
                const bytesReceived = bytes();
                if (bytesReceived === null) {
                  throw new Error("no report");
                }
                const all = line();
                return new Map(
                  Object.entries({
                    a: { bytesReceived, type: "inbound-rtp" },
                    b: { bytesReceived: all, type: "transport" },
                  })
                );
              },
            },
          }
        : undefined,
    identity: `u:${id}`,
    isMicrophoneEnabled: true,
    isSpeaking: false,
  };
  others.set(id, one);
  return one;
};
// LiveKit says that the microphone is on, and nothing of it ever got here.
const unarrived = (id: string): void => {
  others.set(id, {
    getTrackPublication: vi.fn<() => undefined>(),
    identity: `u:${id}`,
    isMicrophoneEnabled: true,
    isSpeaking: false,
  });
};

// An agent in the call, by what it says it is doing.
const agentDoes = (state?: string): void => {
  others.set("lia", {
    attributes: state === undefined ? {} : { state },
    getTrackPublication: vi.fn<() => undefined>(),
    identity: "a:lia",
    isMicrophoneEnabled: true,
    isSpeaking: false,
  });
};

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
          if (saysItLeft) {
            says("Disconnected");
          }
        },
        localParticipant: {
          createTracks: async () => {
            await opening;
            const track = new Track();
            made.push(track);
            return [track];
          },
          createScreenTracks: async (how: unknown) => {
            screenAsked.push(how);
            await choosing();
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
          // As LiveKit does here: it keeps the device, unless told to stop it.
          unpublishTrack: async (track: Track, stops = false) => {
            await Promise.resolve();
            sent = sent.filter((one) => one !== track);
            if (stops) {
              track.stop();
            }
          },
        },
        on: (event: string, listener: Listener) => {
          heard.set(event, [...(heard.get(event) ?? []), listener]);
        },
        remoteParticipants: others,
      };
    }),
    RoomEvent: new Proxy({}, names),
    Track: {
      Kind: { Audio: "audio" },
      Source: {
        Camera: "camera",
        Microphone: "microphone",
        ScreenShare: "screen_share",
      },
    },
    ScreenSharePresets: {
      h1080fps15: { encoding: {}, resolution: {} },
      h720fps5: {},
    },
    TrackEvent: new Proxy({}, names),
    setLogLevel: () => {},
  };
});

const { openMedia } = await import("../src/renderer/src/call-media");

const WANTS = { camera: true, microphone: true };
let news: MediaNews | undefined;
let dropped: string[] = [];
let troubles: string[] = [];
const come = async () =>
  await openMedia(
    "https://popos.test/calls/a/b",
    WANTS,
    (now) => {
      news = now;
    },
    (kind, trouble) => {
      dropped.push(kind);
      troubles.push(trouble);
    }
  );
const mine = () => news?.seats.get("me");

describe("the devices of a call", () => {
  beforeEach(() => {
    made.length = 0;
    screenAsked.length = 0;
    choosing = async () => {
      await Promise.resolve();
    };
    sent = [];
    dropped = [];
    troubles = [];
    heard.clear();
    opening = Promise.resolve();
    unmuting = Promise.resolve();
    saysItLeft = true;
    others.clear();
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
    expect(troubles).toStrictEqual(["unsent"]);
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
      camera.told.get("Restarted")?.();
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

  it("turns off every device as it leaves, without waiting for LiveKit to say so", async () => {
    saysItLeft = false;
    const media = await come();
    await media.turn("microphone", true);
    await media.turn("camera", true);
    media.leave();
    expect(made.map((track) => track.stopped)).toStrictEqual([true, true]);
  });

  it("tells what an agent in the call says it is doing", async () => {
    await come();
    const told = (state?: string) => {
      agentDoes(state);
      says("ParticipantAttributesChanged");
      return news?.agents.get("lia");
    };
    // It says nothing until its first change.
    expect(told()).toBe("listening");
    expect(
      ["listening", "addressed", "thinking", "speaking", "working"].map(told)
    ).toStrictEqual([
      "listening",
      "thinking",
      "thinking",
      "speaking",
      "working",
    ]);
    // No person sits where it does.
    expect([...(news?.seats.keys() ?? [])]).toStrictEqual(["me"]);
  });

  it("turns off every device when LiveKit gives up on the call", async () => {
    const media = await come();
    await media.turn("microphone", true);
    await media.turn("camera", true);
    says("Disconnected");
    expect(news?.line).toBe("lost");
    expect(made.map((track) => track.stopped)).toStrictEqual([true, true]);
  });

  it("says once that LiveKit gave up, whatever opens after", async () => {
    const allowed = latch();
    opening = allowed.opened;
    const media = await come();
    const asked = media.turn("microphone", true);
    says("Disconnected");
    expect(news?.line).toBe("lost");
    news = undefined;
    allowed.open();
    await asked;
    says("ActiveSpeakersChanged");
    expect(news).toBeUndefined();
    expect(made[0]?.stopped).toBeTruthy();
  });

  it("stops a microphone that is back on only after the call was left", async () => {
    const media = await come();
    await media.turn("microphone", true);
    await media.turn("microphone", false);
    const held = latch();
    unmuting = held.opened;
    const asked = media.turn("microphone", true);
    media.leave();
    held.open();
    await asked;
    expect(made[0]?.stopped).toBeTruthy();
  });

  it.each([
    ["blocked", [{ kind: "audioinput", label: "" }]],
    ["missing", [{ kind: "videoinput", label: "Camera" }]],
    ["busy", [{ kind: "audioinput", label: "Headset" }]],
  ])("says why a microphone went off by itself (%s)", async (why, devices) => {
    vi.stubGlobal("window", { isSecureContext: true });
    vi.stubGlobal("navigator", {
      mediaDevices: {
        enumerateDevices: async () => await Promise.resolve(devices),
      },
    });
    try {
      const media = await come();
      await media.turn("microphone", true);
      await media.turn("microphone", false);
      await media.turn("microphone", true);
      await new Promise((resolve) => {
        setTimeout(resolve, 5);
      });
      // Whoever turned it off knows why.
      expect(troubles).toStrictEqual([]);
      // As LiveKit does with one that ended, with no other to use.
      await made[0]?.mute();
      await vi.waitFor(() => {
        expect(troubles).toStrictEqual([why]);
      });
      expect(dropped).toStrictEqual(["microphone"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ["who left", "leave"],
    ["who has it on again", "unmute"],
  ])("says nothing of a microphone that went off to %s", async (_, then) => {
    const looked = latch();
    vi.stubGlobal("window", { isSecureContext: true });
    vi.stubGlobal("navigator", {
      mediaDevices: {
        enumerateDevices: async () => {
          await looked.opened;
          return [];
        },
      },
    });
    try {
      const media = await come();
      await media.turn("microphone", true);
      await made[0]?.mute();
      if (then === "leave") {
        media.leave();
      } else {
        await media.turn("microphone", true);
      }
      looked.open();
      await new Promise((resolve) => {
        setTimeout(resolve, 5);
      });
      expect(dropped).toStrictEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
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

// Someone else's screen, shown or not.
const shows = (id: string, on: boolean): void => {
  others.set(id, {
    getTrackPublication: (what: string) =>
      on && what === "screen_share" ? { videoTrack: { id } } : undefined,
    identity: `u:${id}`,
    isMicrophoneEnabled: false,
    isSpeaking: false,
  });
  says("TrackSubscribed", { track: new Track() });
};

describe("the screens in a call", () => {
  beforeEach(() => {
    made.length = 0;
    sent = [];
    dropped = [];
    troubles = [];
    screenAsked.length = 0;
    heard.clear();
    others.clear();
    saysItLeft = true;
    publishing = async () => {
      await Promise.resolve();
    };
    choosing = async () => {
      await Promise.resolve();
    };
  });

  it("is chosen each time, without the computer's sound", async () => {
    const media = await come();
    await media.turn("screen", true);
    expect(mine()?.screen).toBe(made[0]);
    // Their own isn't one to show them.
    expect(news?.shown).toBeUndefined();
    // Already shown: nothing more to choose.
    await media.turn("screen", true);
    expect(screenAsked).toHaveLength(1);
    await media.turn("screen", false);
    expect(mine()?.screen).toBeUndefined();
    expect(sent).toStrictEqual([]);
    expect(made[0]?.stopped).toBeTruthy();
    await media.turn("screen", true);
    expect(screenAsked).toStrictEqual([
      expect.objectContaining({ audio: false }),
      expect.objectContaining({ audio: false }),
    ]);
    expect(sent).toStrictEqual([made[1]]);
  });

  it("stops by the system's own button, and says nothing went wrong", async () => {
    const media = await come();
    await media.turn("screen", true);
    made[0]?.told.get("Ended")?.();
    await vi.waitFor(() => {
      expect(sent).toStrictEqual([]);
    });
    expect(mine()?.screen).toBeUndefined();
    expect(dropped).toStrictEqual([]);
    // The end of that one says nothing of the next.
    await media.turn("screen", true);
    made[0]?.told.get("Ended")?.();
    await Promise.resolve();
    expect(mine()?.screen).toBe(made[1]);
  });

  it("isn't shown when what they chose closed on the way", async () => {
    const media = await come();
    publishing = async () => {
      const [track] = made;
      if (track) {
        track.mediaStreamTrack.readyState = "ended";
      }
      await Promise.resolve();
    };
    await media.turn("screen", true);
    expect(mine()?.screen).toBeUndefined();
    expect(sent).toStrictEqual([]);
  });

  it("is let go of when it is chosen only after the call was left", async () => {
    const chosen = latch();
    choosing = async () => {
      await chosen.opened;
    };
    const media = await come();
    const asked = media.turn("screen", true);
    media.leave();
    chosen.open();
    await asked;
    expect(made[0]?.stopped).toBeTruthy();
    expect(sent).toStrictEqual([]);
  });

  it("stops with the call, and when it doesn't come back with it", async () => {
    const media = await come();
    await media.turn("screen", true);
    says("Reconnecting");
    sent = [];
    says("Reconnected");
    await vi.waitFor(() => {
      expect(dropped).toStrictEqual(["screen"]);
    });
    expect(mine()?.screen).toBeUndefined();
    expect(made[0]?.stopped).toBeTruthy();
    await media.turn("screen", true);
    media.leave();
    expect(made[1]?.stopped).toBeTruthy();
  });

  it("is the last one to start, of the others, until it stops", async () => {
    shows("ana", false);
    shows("bia", false);
    const media = await come();
    expect(news?.shown).toBeUndefined();
    shows("bia", true);
    expect(news?.shown).toBe("bia");
    // Whoever is listed first started last.
    shows("ana", true);
    expect(news?.shown).toBe("ana");
    shows("ana", false);
    expect(news?.shown).toBe("bia");
    expect(news?.seats.get("bia")?.screen).toStrictEqual({ id: "bia" });
    shows("bia", false);
    expect(news?.shown).toBeUndefined();
    media.leave();
  });
});

const unheard = () => news?.seats.get("ana")?.unheard;
const looks = async (n: number): Promise<void> => {
  await vi.advanceTimersByTimeAsync(n * 2000);
};

describe("the sound of the others in a call", () => {
  let media: Awaited<ReturnType<typeof come>>;
  beforeEach(() => {
    heard.clear();
    others.clear();
    counting = Promise.resolve();
    line = () => performance.now();
    ownLine = undefined;
    vi.useFakeTimers();
  });
  afterEach(() => {
    media.leave();
    vi.useRealTimers();
  });

  it("says when nothing arrives of a microphone that is on, until it does", async () => {
    let bytes = 0;
    other("ana", () => bytes);
    media = await come();
    expect(unheard()).toBeFalsy();
    await looks(3);
    expect(unheard()).toBeFalsy();
    await looks(1);
    expect(unheard()).toBeTruthy();
    // Never of the page's own microphone.
    expect(mine()?.unheard).toBeFalsy();
    bytes = 90;
    await looks(1);
    expect(unheard()).toBeFalsy();
  });

  it("takes someone who says nothing for someone who is heard", async () => {
    let bytes = 0;
    other("ana", () => {
      bytes += 1;
      return bytes;
    });
    media = await come();
    await looks(10);
    expect(unheard()).toBeFalsy();
  });

  it("expects nothing of a microphone that is off, and starts over when it is on", async () => {
    const ana = other("ana", () => 90);
    ana.isMicrophoneEnabled = false;
    media = await come();
    await looks(10);
    expect(unheard()).toBeFalsy();
    ana.isMicrophoneEnabled = true;
    await looks(3);
    expect(unheard()).toBeFalsy();
    await looks(1);
    expect(unheard()).toBeTruthy();
    ana.isMicrophoneEnabled = false;
    says("TrackMuted");
    expect(unheard()).toBeFalsy();
  });

  it("blames nobody while this page has no line, or the browser doesn't say", async () => {
    other("ana", () => 90);
    other("bia", () => null);
    media = await come();
    says("Reconnecting");
    await looks(10);
    expect(unheard()).toBeFalsy();
    says("Reconnected");
    await looks(10);
    expect(unheard()).toBeTruthy();
    expect(news?.seats.get("bia")?.unheard).toBeFalsy();
  });

  it("blames nobody when nothing at all comes in, before LiveKit says why", async () => {
    let bytes = 0;
    other("ana", () => bytes);
    media = await come();
    await looks(1);
    bytes = 90;
    await looks(1);
    const stopped = performance.now() + 1;
    line = () => stopped;
    await looks(10);
    expect(news?.line).toBe("on");
    expect(unheard()).toBeFalsy();
    // The connection is back, and she isn't. One look had counted: some of the
    // connection had still come in since the one before.
    line = () => performance.now();
    await looks(1);
    expect(unheard()).toBeFalsy();
    await looks(1);
    expect(unheard()).toBeTruthy();
  });

  // LiveKit says who came and who turned the microphone on while the media is
  // dead: what is new comes by nothing, and has nothing to compare with.
  it("blames nobody who came, or turned the microphone on, with the media dead", async () => {
    other("ana", () => 90);
    media = await come();
    await looks(1);
    line = () => 5;
    await looks(1);
    // LiveKit's word came, and the sound has no way to.
    unarrived("bia");
    await looks(10);
    expect(unheard()).toBeFalsy();
    expect(news?.seats.get("bia")?.unheard).toBeFalsy();
    line = () => performance.now();
    await looks(3);
    expect(news?.seats.get("bia")?.unheard).toBeTruthy();
  });

  it("knows its own dead line by whoever is muted, or by what it sends", async () => {
    const ana = other("ana", () => 90);
    ana.isMicrophoneEnabled = false;
    media = await come();
    line = () => 5;
    await looks(2);
    unarrived("bia");
    await looks(10);
    expect(news?.seats.get("bia")?.unheard).toBeFalsy();
    // Alone until now, with a microphone of its own.
    others.delete("ana");
    await media.turn("microphone", true);
    await looks(10);
    expect(news?.seats.get("bia")?.unheard).toBeFalsy();
    line = () => performance.now();
    await looks(4);
    expect(news?.seats.get("bia")?.unheard).toBeTruthy();
  });

  it("takes no sign from what it sends by while everyone it hears stands still", async () => {
    const ana = other("ana", () => 90);
    ana.isMicrophoneEnabled = false;
    media = await come();
    await media.turn("microphone", true);
    line = () => 5;
    // Another connection, and that one lives.
    ownLine = () => performance.now();
    await looks(2);
    unarrived("bia");
    await looks(10);
    expect(news?.seats.get("bia")?.unheard).toBeFalsy();
  });

  it("takes no count that falls for a sign of life", async () => {
    let left = 1_000_000;
    other("ana", () => 90);
    line = () => {
      left -= 1000;
      return left;
    };
    media = await come();
    await looks(10);
    expect(unheard()).toBeFalsy();
    // The count goes on from where it fell to.
    line = () => performance.now();
    await looks(4);
    expect(unheard()).toBeTruthy();
  });

  it("doubts nobody where the browser says nothing of the connection", async () => {
    other("ana", () => 90);
    line = () => null;
    media = await come();
    await looks(10);
    expect(unheard()).toBeFalsy();
  });

  it("says so of a microphone that never sent a thing, which the browser says nothing of", async () => {
    other("ana", () => 0);
    line = () => null;
    media = await come();
    await looks(4);
    expect(unheard()).toBeTruthy();
  });

  it("knows a live connection by its answers alone", async () => {
    others.set("ana", {
      getTrackPublication: () => ({
        track: {
          getRTCStatsReport: async () =>
            await Promise.resolve(
              new Map([
                ["a", { bytesReceived: 90, type: "inbound-rtp" }],
                [
                  "b",
                  {
                    bytesReceived: 120,
                    responsesReceived: line(),
                    type: "candidate-pair",
                  },
                ],
              ])
            ),
        },
      }),
      identity: "u:ana",
      isMicrophoneEnabled: true,
      isSpeaking: false,
    });
    media = await come();
    await looks(4);
    expect(unheard()).toBeTruthy();
  });

  it("starts over once the browser stopped saying", async () => {
    let bytes: number | null = 90;
    other("ana", () => bytes);
    media = await come();
    await looks(3);
    bytes = null;
    await looks(1);
    bytes = 90;
    await looks(3);
    expect(unheard()).toBeFalsy();
    await looks(1);
    expect(unheard()).toBeTruthy();
  });

  it("takes back what it said the moment it can't know, or they mute", async () => {
    const ana = other("ana", () => 90);
    media = await come();
    await looks(4);
    expect(unheard()).toBeTruthy();
    says("Reconnecting");
    expect(unheard()).toBeFalsy();
    says("Reconnected");
    expect(unheard()).toBeFalsy();
    await looks(4);
    expect(unheard()).toBeTruthy();
    // Off and on again between two looks.
    ana.isMicrophoneEnabled = false;
    says("TrackMuted");
    ana.isMicrophoneEnabled = true;
    says("TrackUnmuted");
    expect(unheard()).toBeFalsy();
    await looks(4);
    others.clear();
    says("ParticipantDisconnected");
    others.set("ana", ana);
    says("ParticipantConnected");
    expect(unheard()).toBeFalsy();
  });

  it("takes a browser slow to count for one look, not for many", async () => {
    other("ana", () => 90);
    media = await come();
    const held = latch();
    counting = held.opened;
    await looks(5);
    held.open();
    await looks(1);
    expect(unheard()).toBeFalsy();
    await looks(2);
    expect(unheard()).toBeTruthy();
  });

  it("says so of a microphone that never got here at all", async () => {
    unarrived("ana");
    media = await come();
    await looks(4);
    expect(unheard()).toBeTruthy();
  });

  it("asks nothing more once the call is left", async () => {
    saysItLeft = false;
    const bytes = vi.fn<() => number>(() => 0);
    other("ana", bytes);
    media = await come();
    await looks(1);
    media.leave();
    bytes.mockClear();
    await looks(5);
    expect(bytes).not.toHaveBeenCalled();
  });
});
