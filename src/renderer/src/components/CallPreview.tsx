// Before entering a call (docs/postgres-calls.md): how this person looks and
// sounds, and with which camera and microphone. Nothing here reaches anyone
// until they enter.
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";

import { L } from "../../../shared/lang";
import type { Agent, Conversation } from "../../../shared/types";
import {
  cameraOffered,
  devicesOf,
  keepWants,
  lastWants,
  listen,
  onCameraOff,
  troubleOf,
} from "../call-devices";
import type { DeviceKind, Trouble } from "../call-devices";
import { enterCall, useMine } from "../call-room";
import { useCallIn } from "../calls";
import { conversationTitle, initials, useStore, youPerson } from "../store";
import { useAgentOf } from "./CallAgent";
import { CallSwitch, CallTrouble } from "./CallSwitch";
import { Modal } from "./Modal";
import { PersonAvatar } from "./PersonPicture";
import { Select } from "./Select";
import { AgentAvatar } from "./ui";

import "../calls.css";

interface Heard {
  devices: MediaDeviceInfo[];
  stream?: MediaStream;
  trouble?: Trouble;
}

const stop = (stream: MediaStream | undefined): void => {
  for (const track of stream?.getTracks() ?? []) {
    track.stop();
  }
};

function useDevice(
  kind: DeviceKind,
  on: boolean,
  id: string | undefined
): Heard {
  const [heard, setHeard] = useState<Heard>({ devices: [] });
  useEffect(() => {
    let open = on;
    let stream: MediaStream | undefined;
    const start = async (): Promise<void> => {
      try {
        const got = await listen(kind, id);
        if (!open) {
          stop(got);
          return;
        }
        stream = got;
        const devices = await devicesOf(kind);
        if (open) {
          setHeard({ devices, stream: got });
        }
      } catch (error) {
        if (open) {
          const trouble = troubleOf(error);
          setHeard(({ devices }) => ({ devices, trouble }));
        }
      }
    };
    if (on) {
      void start();
    }
    return () => {
      open = false;
      stop(stream);
      setHeard(({ devices }) => ({ devices }));
    };
  }, [kind, on, id]);
  return heard;
}

// How loud the microphone hears.
const Level = ({ stream }: { stream: MediaStream }): ReactNode => {
  const bar = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const context = new AudioContext();
    const analyser = context.createAnalyser();
    context.createMediaStreamSource(stream).connect(analyser);
    const samples = new Uint8Array(analyser.fftSize);
    let frame = 0;
    const draw = (): void => {
      analyser.getByteTimeDomainData(samples);
      const peak = Math.max(...samples.map((s) => Math.abs(s - 128))) / 128;
      bar.current?.style.setProperty("--level", String(Math.min(1, peak * 3)));
      frame = requestAnimationFrame(draw);
    };
    draw();
    return () => {
      cancelAnimationFrame(frame);
      void context.close();
    };
  }, [stream]);
  return <span aria-hidden="true" className="call-level" ref={bar} />;
};

const OwnPicture = ({ stream }: { stream: MediaStream }): ReactNode => {
  const video = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    if (video.current) {
      video.current.srcObject = stream;
    }
  }, [stream]);
  return (
    <video
      aria-label={L("ui.calls.yourCamera")}
      autoPlay
      className="is-mirrored"
      muted
      playsInline
      ref={video}
    />
  );
};

const Devices = ({
  devices,
  id,
  label,
  onChange,
}: {
  devices: MediaDeviceInfo[];
  id: string | undefined;
  label: string;
  onChange: (id: string) => void;
}): ReactNode =>
  devices.length < 2 ? null : (
    <Select
      label={label}
      onChange={(value) => {
        if (value !== null) {
          onChange(value);
        }
      }}
      options={devices.map((d) => ({ label: d.label, value: d.deviceId }))}
      value={id ?? devices[0]?.deviceId ?? null}
    />
  );

// What the preview shows: the agent being called, or how this person looks.
const Face = ({
  agent,
  camera,
}: {
  agent: Agent | undefined;
  camera: MediaStream | undefined;
}): ReactNode => {
  const you = useStore(youPerson);
  if (agent) {
    return (
      <span aria-hidden="true">
        <AgentAvatar agent={agent} size={72} still />
      </span>
    );
  }
  return camera ? (
    <OwnPicture stream={camera} />
  ) : (
    <>
      <PersonAvatar
        id={you?.id}
        initials={initials(you?.name ?? "")}
        size={72}
      />
      <span className="small">{L("ui.calls.cameraIsOff")}</span>
    </>
  );
};

export const CallPreview = ({
  conversation,
  onClose,
}: {
  conversation: Conversation;
  onClose: () => void;
}): ReactNode => {
  const { id: conversationId, pair } = conversation;
  const agent = useAgentOf(conversationId);
  // An agent hears, and sees nothing.
  const seen = agent === undefined;
  const toOne = pair === true || !seen;
  const call = useCallIn(conversationId);
  const mine = useMine();
  const title = useStore((s) => conversationTitle(s, conversation));
  const [wants, setWants] = useState(lastWants);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string>();
  // Closed before the server answers, however it was closed: they gave up.
  const entering = useRef<AbortController>(undefined);
  useEffect(
    () => () => {
      entering.current?.abort();
    },
    []
  );
  useEffect(
    () =>
      // Nobody is in a call yet, and nobody sees that they are heard.
      onCameraOff(() => {
        setWants((now) => ({ ...now, camera: false, microphone: false }));
      }),
    []
  );
  const microphone = useDevice(
    "microphone",
    wants.microphone,
    wants.microphoneId
  );
  const camera = useDevice("camera", seen && wants.camera, wants.cameraId);
  const enter = async (): Promise<void> => {
    setBusy(true);
    setRefusal(undefined);
    keepWants(wants);
    const given = new AbortController();
    entering.current = given;
    try {
      await enterCall(
        call ? { callId: call.id } : { conversationId },
        {
          ...wants,
          camera: seen && wants.camera && camera.trouble === undefined,
          microphone: wants.microphone && microphone.trouble === undefined,
        },
        given.signal
      );
      // Closed already, what is open now is another.
      if (!given.signal.aborted) {
        onClose();
      }
    } catch (error) {
      setRefusal(
        error instanceof Error ? error.message : L("ui.store.tryAgain")
      );
      setBusy(false);
    }
  };
  let go = L("ui.calls.start");
  if (call) {
    go = L("ui.calls.enter");
  } else if (toOne) {
    go = L("ui.calls.call");
  }
  return (
    <Modal
      className="call-preview"
      onClose={onClose}
      title={
        toOne
          ? L("ui.calls.withName", { name: title })
          : L("ui.calls.inChannel", { name: title })
      }
    >
      <div className="call-preview__picture">
        <Face agent={agent} camera={camera.stream} />
        <div className="call-preview__switches">
          <CallSwitch
            kind="microphone"
            on={wants.microphone}
            onChange={(on) => {
              setWants({ ...wants, microphone: on });
            }}
          />
          {seen && (
            <CallSwitch
              disabled={!cameraOffered()}
              kind="camera"
              on={wants.camera}
              onChange={(on) => {
                setWants({ ...wants, camera: on });
              }}
            />
          )}
        </div>
      </div>
      {microphone.stream && <Level stream={microphone.stream} />}
      <Devices
        devices={microphone.devices}
        id={wants.microphoneId}
        label={L("ui.calls.microphone")}
        onChange={(microphoneId) => {
          setWants({ ...wants, microphoneId });
        }}
      />
      <Devices
        devices={camera.devices}
        id={wants.cameraId}
        label={L("ui.calls.camera")}
        onChange={(cameraId) => {
          setWants({ ...wants, cameraId });
        }}
      />
      <CallTrouble kind="microphone" trouble={microphone.trouble} />
      <CallTrouble kind="camera" trouble={camera.trouble} />
      {!seen && <p className="small">{L("ui.calls.agentPrivacy")}</p>}
      {seen && !cameraOffered() && (
        <p className="muted small">{L("ui.calls.noCameraInTheApp")}</p>
      )}
      {pair === true && !call && (
        <p className="muted small">{L("ui.calls.willRing", { name: title })}</p>
      )}
      {mine !== undefined && mine.conversationId !== conversationId && (
        <p className="muted small">{L("ui.calls.leavesTheOther")}</p>
      )}
      {refusal !== undefined && (
        <p className="call-trouble small" role="alert">
          {refusal}
        </p>
      )}
      <footer className="modal__foot">
        <span className="grow" />
        <button
          className="btn btn--ghost btn--sm"
          onClick={onClose}
          type="button"
        >
          {L("ui.calls.cancel")}
        </button>
        <button
          className="btn btn--primary btn--sm"
          disabled={busy}
          onClick={() => {
            void enter();
          }}
          type="button"
        >
          {go}
        </button>
      </footer>
    </Modal>
  );
};
