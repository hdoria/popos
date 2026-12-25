// The audio and video of a call, by LiveKit's own browser client. Only
// call-room.ts imports it, once someone enters a call: it is a large part of
// the page that most openings don't need.
import { LogLevel, Room, RoomEvent, setLogLevel, Track } from "livekit-client";
import type { LocalTrack, Participant } from "livekit-client";

import type { DeviceKind, Wants } from "./call-devices";

// Someone in the room. Their name is never asked of LiveKit: it is looked up in
// PopOS, by their id.
export interface Seat {
  muted: boolean;
  picture?: Pick<Track, "attach" | "detach">;
  speaking: boolean;
}

export interface MediaNews {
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
  RoomEvent.ParticipantConnected,
  RoomEvent.ParticipantDisconnected,
  RoomEvent.TrackMuted,
  RoomEvent.TrackPublished,
  RoomEvent.TrackSubscribed,
  RoomEvent.TrackUnmuted,
  RoomEvent.TrackUnpublished,
  RoomEvent.TrackUnsubscribed,
] as const;

const seatOf = (one: Participant): Seat => {
  const camera = one.getTrackPublication(Track.Source.Camera);
  const picture =
    camera?.isMuted === false ? (camera.videoTrack ?? undefined) : undefined;
  return {
    muted: !one.isMicrophoneEnabled,
    speaking: one.isSpeaking,
    ...(picture === undefined ? {} : { picture }),
  };
};

const seatsOf = (room: Room): ReadonlyMap<string, Seat> =>
  new Map(
    [room.localParticipant, ...room.remoteParticipants.values()]
      .filter((one) => one.identity.startsWith("u:"))
      .map((one) => [one.identity.slice(2), seatOf(one)])
  );

const SOURCES = {
  camera: Track.Source.Camera,
  microphone: Track.Source.Microphone,
} as const;

const chosen = (id: string | undefined): { deviceId?: string } =>
  id === undefined ? {} : { deviceId: id };

export async function openMedia(
  address: string,
  wants: Wants,
  hear: (news: MediaNews) => void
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
  let line: MediaNews["line"] = "on";
  const tell = (): void => {
    hear({ line, seats: seatsOf(room), silent: !room.canPlaybackAudio });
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
  // LiveKit goes on opening a device after its room is left, and would leave the
  // camera's light on: each one is opened here, and stopped with the call.
  const me = room.localParticipant;
  const open = new Set<LocalTrack>();
  let left = false;
  const stopAll = (): void => {
    left = true;
    for (const track of open) {
      track.stop();
    }
    open.clear();
  };
  room.on(RoomEvent.Disconnected, () => {
    stopAll();
    now("lost")();
  });
  const turnOff = async (kind: DeviceKind): Promise<void> => {
    if (kind === "microphone") {
      await me.setMicrophoneEnabled(false);
      return;
    }
    const track = me.getTrackPublication(SOURCES.camera)?.track;
    if (track !== undefined) {
      open.delete(track);
      await me.unpublishTrack(track, true);
    }
  };
  const turnOn = async (kind: DeviceKind): Promise<void> => {
    const there = me.getTrackPublication(SOURCES[kind]);
    if (there !== undefined) {
      await there.unmute();
      return;
    }
    const tracks = await me.createTracks(
      kind === "camera" ? { video: true } : { audio: true }
    );
    for (const track of tracks) {
      if (left) {
        track.stop();
      } else {
        open.add(track);
      }
    }
    try {
      await Promise.all(
        [...tracks]
          .filter((track) => open.has(track))
          .map(async (track) => await me.publishTrack(track))
      );
    } catch {
      for (const track of tracks) {
        track.stop();
        open.delete(track);
      }
      if (!left) {
        throw new DOMException("", "NetworkError");
      }
    }
  };
  // One at a time for each device, so what was asked last is how it stays.
  const turning: Record<DeviceKind, Promise<void>> = {
    camera: Promise.resolve(),
    microphone: Promise.resolve(),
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
      const before = turning[kind];
      const work = (async () => {
        await before;
        await (on ? turnOn(kind) : turnOff(kind));
      })();
      turning[kind] = work.catch(() => {
        // Whoever asked for that one was told.
      });
      await work;
      tell();
    },
  };
}
