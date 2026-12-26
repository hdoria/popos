// The camera or the microphone of a call, on or off, and what is wrong with it.
import type { ReactNode } from "react";

import { L } from "../../../shared/lang";
import { inTheApp } from "../call-devices";
import type { DeviceKind, Trouble } from "../call-devices";
import { Icon } from "./ui";

const wordsOf = (kind: DeviceKind, on: boolean): string => {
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
  kind: DeviceKind;
  on: boolean;
  onChange: (on: boolean) => void;
}): ReactNode => {
  const words = wordsOf(kind, on);
  const icons = {
    camera: on ? "camera" : "cameraOff",
    microphone: on ? "mic" : "micOff",
  } as const;
  return (
    <button
      aria-label={words}
      className={`call-switch ${on ? "" : "is-off"}`}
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

const troubleWords = (what: DeviceKind, trouble: Trouble): string =>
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
  kind: DeviceKind;
  trouble: Trouble | undefined;
}): ReactNode =>
  trouble === undefined ? null : (
    <p className="call-trouble small" role="status">
      {troubleWords(kind, trouble)}
    </p>
  );
