// The audio and video of a call, by LiveKit's own browser client. Only
// call-room.ts imports it, once someone enters a call: it is a large part of
// the page that most openings don't need.
import {
  LogLevel,
  Room,
  RoomEvent,
  setLogLevel,
  Track,
  TrackEvent,
} from "livekit-client";
import type {
  LocalTrack,
  Participant,
  RemoteParticipant,
  RemoteTrack,
} from "livekit-client";

import { whyOff } from "./call-devices";
import type { DeviceKind, Trouble, Wants } from "./call-devices";

// What puts a camera in a <video> of the page, and takes it out.
export interface Picture {
  attach: (element: HTMLMediaElement) => unknown;
  detach: (element: HTMLMediaElement) => unknown;
}

// Someone in the room. Their name is never asked of LiveKit: it is looked up in
// PopOS, by their id.
export interface Seat {
  muted: boolean;
  picture?: Picture;
  speaking: boolean;
  // Their microphone is on, and nothing of it arrives here.
  unheard: boolean;
}

// What an agent in the room is doing, as it says itself.
export type AgentDoing = "listening" | "speaking" | "thinking" | "working";

export interface MediaNews {
  // By the agent's id.
  agents: ReadonlyMap<string, AgentDoing>;
  // `lost`: it gave up coming back.
  line: "lost" | "on" | "retrying";
  // By the person's id.
  seats: ReadonlyMap<string, Seat>;
  // The browser plays nothing until the person clicks.
  silent: boolean;
}

export interface Media {
  leave: () => void;
  play: () => Promise<void>;
  // Throws the browser's own error for the device, or a NetworkError when what
  // it hears or sees didn't reach the call.
  turn: (kind: DeviceKind, on: boolean) => Promise<void>;
}

const SEATS = [
  RoomEvent.ActiveSpeakersChanged,
  RoomEvent.AudioPlaybackStatusChanged,
  RoomEvent.LocalTrackPublished,
  RoomEvent.LocalTrackUnpublished,
  RoomEvent.ParticipantAttributesChanged,
  RoomEvent.ParticipantConnected,
  RoomEvent.ParticipantDisconnected,
  RoomEvent.TrackMuted,
  RoomEvent.TrackPublished,
  RoomEvent.TrackSubscribed,
  RoomEvent.TrackUnmuted,
  RoomEvent.TrackUnpublished,
  RoomEvent.TrackUnsubscribed,
] as const;

// A microphone that is on sends something even in silence: this many looks in a
// row without a byte more, and it isn't arriving.
const LOOK_MS = 2000;
const LOOKS = 3;

// What came so far: the bytes of someone's sound, and signs of life of the
// connection it comes by, which has some even when nobody sends anything. No
// `line`: none of the sound ever came, so nothing says what it would come by.
interface Arrived {
  line: number | undefined;
  sound: number;
}

// `undefined`: the browser didn't say, which is no reason to doubt the sound.
const arrivedOf = async (
  track: LocalTrack | RemoteTrack | undefined
): Promise<Arrived | undefined> => {
  if (track === undefined) {
    return { line: undefined, sound: 0 };
  }
  let report: RTCStatsReport | undefined;
  try {
    report = await track.getRTCStatsReport();
  } catch {
    return undefined;
  }
  let sound = 0;
  let signs: number | undefined;
  // oxlint-disable-next-line unicorn/no-array-for-each -- the browser's own report offers no typed iterator
  report?.forEach((one: Record<string, unknown>) => {
    const { bytesReceived: bytes, responsesReceived: answers, type } = one;
    if (type === "inbound-rtp") {
      sound += typeof bytes === "number" ? bytes : 0;
    } else if (type === "transport" || type === "candidate-pair") {
      // Firefox has only the second. The answers are to the browser's own knocks,
      // every few seconds.
      for (const sign of [bytes, answers]) {
        if (typeof sign === "number") {
          signs = (signs ?? 0) + sign;
        }
      }
    }
  });
  return signs === undefined && sound > 0 ? undefined : { line: signs, sound };
};

const seatOf = (one: Participant): Omit<Seat, "unheard"> => {
  const camera = one.getTrackPublication(Track.Source.Camera);
  const picture =
    camera?.isMuted === false ? (camera.videoTrack ?? undefined) : undefined;
  return {
    muted: !one.isMicrophoneEnabled,
    speaking: one.isSpeaking,
    ...(picture === undefined ? {} : { picture }),
  };
};

const doingOf = ({ attributes }: Participant): AgentDoing => {
  const { state } = attributes;
  // It heard its turn, and is about to think of an answer.
  if (state === "addressed") {
    return "thinking";
  }
  return state === "speaking" || state === "thinking" || state === "working"
    ? state
    : "listening";
};

const chosen = (id: string | undefined): { deviceId?: string } =>
  id === undefined ? {} : { deviceId: id };

export async function openMedia(
  address: string,
  wants: Wants,
  hear: (news: MediaNews) => void,
  // A device that was on was turned off, and not by the person.
  dropped: (kind: DeviceKind, trouble: Trouble) => void
): Promise<Media> {
  setLogLevel(LogLevel.error);
  const room = new Room({
    adaptiveStream: true,
    audioCaptureDefaults: chosen(wants.microphoneId),
    // A link that opens the mail program looks like leaving the page, and isn't.
    disconnectOnPageLeave: false,
    dynacast: true,
    videoCaptureDefaults: chosen(wants.cameraId),
  });
  const me = room.localParticipant;
  // One track of each device for the whole call, muted and unmuted. A muted
  // camera is off. LiveKit takes both out and publishes them again when it
  // reconnects, so its own list says nothing meanwhile: looking there, a second
  // microphone would open, that no button mutes.
  const own = new Map<DeviceKind, LocalTrack>();
  let line: MediaNews["line"] = "on";
  const mySeat = (): Seat => {
    const camera = own.get("camera");
    return {
      muted: own.get("microphone")?.isMuted !== false,
      speaking: me.isSpeaking,
      unheard: false,
      ...(camera?.isMuted === false ? { picture: camera } : {}),
    };
  };
  // What had arrived of each one's sound, and for how many looks it is the same.
  const sound = new Map<string, { sound: number; still: number }>();
  const unheard = (identity: string): boolean =>
    (sound.get(identity)?.still ?? 0) >= LOOKS;
  // Whoever has the microphone on, while this page has a line to hear them by.
  const speaks = (one: RemoteParticipant): boolean =>
    line === "on" && one.isMicrophoneEnabled;
  // It ended, and the page was told: what comes after, as a device that only
  // then opened, would tell it again, and draw anew the button to come back.
  let over = false;
  const tell = (): void => {
    if (over) {
      return;
    }
    // Muted, gone or out of reach: it starts over when they are back.
    const now = new Set(
      [...room.remoteParticipants.values()]
        .filter(speaks)
        .map((one) => one.identity)
    );
    for (const identity of sound.keys()) {
      if (!now.has(identity)) {
        sound.delete(identity);
      }
    }
    const others = [...room.remoteParticipants.values()].map((one) => {
      const { identity } = one;
      return [
        identity,
        { ...seatOf(one), unheard: unheard(identity) },
      ] as const;
    });
    const seats = new Map(
      [[me.identity, mySeat()] as const, ...others]
        .filter(([identity]) => identity.startsWith("u:"))
        .map(([identity, seat]) => [identity.slice(2), seat])
    );
    const agents = new Map(
      [...room.remoteParticipants.values()]
        .filter(({ identity }) => identity.startsWith("a:"))
        .map((one) => [one.identity.slice(2), doingOf(one)])
    );
    hear({ agents, line, seats, silent: !room.canPlaybackAudio });
  };
  const now = (next: MediaNews["line"]) => (): void => {
    line = next;
    tell();
  };
  // Heard whatever is on screen; a picture is shown by whoever draws it.
  room.on(RoomEvent.TrackSubscribed, (track) => {
    if (track.kind === Track.Kind.Audio) {
      track.attach();
    }
  });
  room.on(RoomEvent.TrackUnsubscribed, (track) => {
    track.detach();
  });
  // This server lets in by the page's own cookie; a credential here means
  // nothing to it (src/server/call-door.ts).
  await room.connect(address, "none");
  for (const event of SEATS) {
    room.on(event, tell);
  }
  room.on(RoomEvent.Reconnecting, now("retrying"));
  room.on(RoomEvent.Reconnected, now("on"));
  let left = false;
  // The signs of life at the last look, by whose track says them, this page's
  // own among them.
  let signs = new Map<string, number>();
  // Whose signs were known, and whether there are more now. A count that falls is
  // of another connection, and goes on from there.
  const lived = (
    looked: (readonly [string, Arrived | undefined])[]
  ): Map<string, boolean> => {
    const before = signs;
    const counts = looked.flatMap(([whose, arrived]) =>
      arrived?.line === undefined ? [] : [[whose, arrived.line] as const]
    );
    signs = new Map(counts);
    return new Map(
      counts.flatMap(([whose, count]) => {
        const last = before.get(whose);
        return last === undefined ? [] : [[whose, count > last] as const];
      })
    );
  };
  // One look at a time: many answered together would count as many.
  let busy = false;
  const look = async (): Promise<void> => {
    if (busy) {
      return;
    }
    busy = true;
    const people = [...room.remoteParticipants.values()];
    const [mine, looked] = await Promise.all([
      arrivedOf(own.get("microphone") ?? own.get("camera")),
      Promise.all(
        people.map(async (one) => {
          const heard = one.getTrackPublication(Track.Source.Microphone);
          return [one.identity, await arrivedOf(heard?.track)] as const;
        })
      ),
    ]);
    busy = false;
    if (left) {
      return;
    }
    // Nothing at all came in: it is this page's own line, long before LiveKit
    // says so, and it tells nothing of anyone. What this page sends by may be
    // another connection, so it counts only when nobody else's says.
    const more = lived([[me.identity, mine], ...looked]);
    const theirs = [...more].filter(([whose]) => whose !== me.identity);
    const known = theirs.length > 0 ? theirs : [...more];
    const dead = known.length > 0 && !known.some(([, lives]) => lives);
    for (const [identity, arrived] of looked) {
      const last = sound.get(identity);
      if (arrived === undefined) {
        sound.delete(identity);
      } else if (last?.sound !== arrived.sound) {
        sound.set(identity, { sound: arrived.sound, still: 0 });
      } else if (
        arrived.line === undefined ? !dead : more.get(identity) === true
      ) {
        last.still += 1;
      }
    }
    tell();
  };
  const looking = setInterval(() => {
    void look();
  }, LOOK_MS);
  // LiveKit goes on opening a device after its room is left, and would leave the
  // camera's light on: each one is opened here, and stopped with the call.
  const opened = new Set<LocalTrack>();
  const stopAll = (): void => {
    left = true;
    clearInterval(looking);
    for (const track of opened) {
      track.stop();
    }
  };
  room.on(RoomEvent.Disconnected, () => {
    stopAll();
    now("lost")();
    over = true;
  });
  // One at a time for each device, so what was asked last is how it stays.
  const turning: Record<DeviceKind, Promise<void>> = {
    camera: Promise.resolve(),
    microphone: Promise.resolve(),
  };
  const inTurn = async (
    kind: DeviceKind,
    work: () => Promise<unknown>
  ): Promise<void> => {
    const before = turning[kind];
    const done = (async () => {
      await before;
      await work();
    })();
    turning[kind] = done.catch(() => {
      // Whoever asked for that one was told.
    });
    await done;
  };
  // LiveKit opens each device again when it reconnects, and says nothing when
  // one doesn't open: it would look on here, and no one would hear it. Cut off
  // again meanwhile, it may keep one on the connection it had before.
  const reaches = (track: LocalTrack): boolean =>
    track.sender?.transport?.state !== "closed" &&
    me.getTrackPublications().some((one) => one.track === track);
  const lost = new Set<LocalTrack>();
  const check = async (kind: DeviceKind): Promise<void> => {
    await inTurn(kind, async () => {
      const track = own.get(kind);
      if (track === undefined || line !== "on") {
        return;
      }
      if (!reaches(track)) {
        own.delete(kind);
        lost.add(track);
        track.stop();
        tell();
        if (!track.isMuted) {
          dropped(kind, "unsent");
        }
      } else if (kind === "camera" && track.isMuted) {
        // Turned off while LiveKit opened it: it did, light and all.
        track.mediaStreamTrack.stop();
      }
      await Promise.resolve();
    });
  };
  const checkAll = (): void => {
    void check("camera");
    void check("microphone");
  };
  room.on(RoomEvent.Reconnected, checkAll);
  room.on(RoomEvent.LocalTrackUnpublished, checkAll);
  // One that opened too late, after another one here took its place.
  room.on(RoomEvent.LocalTrackPublished, ({ track }) => {
    if (track !== undefined && lost.has(track)) {
      void me.unpublishTrack(track, true);
    }
  });
  // LiveKit mutes a device that ended, unplugged or no longer allowed, once it
  // finds no other to use, and doesn't say why.
  const muting = new Set<DeviceKind>();
  const ended = async (kind: DeviceKind): Promise<void> => {
    if (muting.has(kind)) {
      return;
    }
    const trouble = await whyOff(kind);
    if (!left && own.get(kind)?.isMuted === true) {
      dropped(kind, trouble);
    }
  };
  const turnOff = async (kind: DeviceKind): Promise<void> => {
    muting.add(kind);
    try {
      await own.get(kind)?.mute();
    } finally {
      muting.delete(kind);
    }
  };
  const publish = async (
    kind: DeviceKind,
    track: LocalTrack
  ): Promise<void> => {
    opened.add(track);
    // LiveKit opens a lost device again by itself, a camera turned off meanwhile
    // among them.
    track.on(TrackEvent.Restarted, () => {
      void check(kind);
    });
    track.on(TrackEvent.Muted, () => {
      void ended(kind);
    });
    if (left) {
      track.stop();
      return;
    }
    try {
      await me.publishTrack(track);
      own.set(kind, track);
    } catch {
      track.stop();
      opened.delete(track);
      if (!left) {
        throw new DOMException("", "NetworkError");
      }
    }
  };
  const turnOn = async (kind: DeviceKind): Promise<void> => {
    const track = own.get(kind);
    if (track === undefined) {
      const tracks = await me.createTracks(
        kind === "camera" ? { video: true } : { audio: true }
      );
      await Promise.all(
        tracks.map(async (one) => {
          await publish(kind, one);
        })
      );
      return;
    }
    await track.unmute();
    if (left) {
      track.stop();
    }
  };
  tell();
  return {
    leave: () => {
      stopAll();
      void room.disconnect();
    },
    play: async () => {
      await room.startAudio();
    },
    turn: async (kind, on) => {
      await inTurn(kind, async () => {
        await (on ? turnOn(kind) : turnOff(kind));
      });
      tell();
    },
  };
}
