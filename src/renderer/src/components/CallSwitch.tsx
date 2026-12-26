// The camera, the microphone or the screen in a call, on or off, and what is
// wrong with it.
import type { ReactNode } from "react";

import { L } from "../../../shared/lang";
import { inTheApp } from "../call-devices";
import type { DeviceKind, SharedKind, Trouble } from "../call-devices";
import { Icon } from "./ui";

const wordsOf = (kind: SharedKind, on: boolean): string => {
  if (kind === "screen") {
    return on ? L("ui.calls.stopSharing") : L("ui.calls.shareScreen");
  }
  if (kind === "camera") {
    return on ? L("ui.calls.turnCameraOff") : L("ui.calls.turnCameraOn");
  }
  return on ? L("ui.calls.mute") : L("ui.calls.unmute");
};

export const CallSwitch = ({
  disabled = false,
  kind,
  on,
  onChange,
}: {
  disabled?: boolean;
  kind: SharedKind;
  on: boolean;
  onChange: (on: boolean) => void;
}): ReactNode => {
  const words = wordsOf(kind, on);
  const icons = {
    camera: on ? "camera" : "cameraOff",
    microphone: on ? "mic" : "micOff",
    screen: "screen",
  } as const;
  // A screen not shown is nothing missing from the call.
  const offLook = kind === "screen" ? "" : "is-off";
  const onLook = kind === "screen" ? "is-sharing" : "";
  return (
    <button
      aria-label={words}
      className={`call-switch ${on ? onLook : offLook}`}
      disabled={disabled}
      onClick={() => {
        onChange(!on);
      }}
      title={words}
      type="button"
    >
      <Icon name={icons[kind]} size={18} />
    </button>
  );
};

const screenWords = (trouble: Trouble): string => {
  if (trouble === "blocked") {
    return inTheApp()
      ? L("ui.calls.screenBlockedInTheApp")
      : L("ui.calls.screenBlocked");
  }
  return trouble === "unsent"
    ? L("ui.calls.screenUnsent")
    : L("ui.calls.screenBusy");
};
const deviceWords = (what: DeviceKind, trouble: Trouble): string =>
  ({
    blocked: inTheApp()
      ? L("ui.calls.blockedInTheApp", { what })
      : L("ui.calls.blocked", { what }),
    busy: L("ui.calls.busy", { what }),
    insecure: L("ui.calls.insecure"),
    missing: L("ui.calls.missing", { what }),
    unsent: L("ui.calls.unsent", { what }),
  })[trouble];

export const CallTrouble = ({
  kind,
  trouble,
}: {
  kind: SharedKind;
  trouble: Trouble | undefined;
}): ReactNode =>
  trouble === undefined ? null : (
    <p className="call-trouble small" role="status">
      {kind === "screen" ? screenWords(trouble) : deviceWords(kind, trouble)}
    </p>
  );
