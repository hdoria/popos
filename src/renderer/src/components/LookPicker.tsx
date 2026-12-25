// How an agent looks: picking its color and its face, on the agent's page, in
// the onboarding and in the editor on PostgreSQL.
import type { AvatarDefinition } from "open-bot-avatar";
import { useId, useRef, useState } from "react";
import type { CSSProperties, ReactNode, RefObject } from "react";

import { AGENT_COLORS } from "../../../shared/agents";
import { FACE } from "../../../shared/felt";
import { L } from "../../../shared/lang";
import type { Agent, AgentColor, AvatarFinish } from "../../../shared/types";
import { PictureWontFitError, squarePicture } from "../picture-file";
import { AgentAvatar, AVATARS, Icon } from "./ui";

type Patch = (change: Partial<Agent>) => void;

const COLOR_NAME = {
  amber: "ui.pages.amber",
  graphite: "ui.pages.graphite",
  green: "ui.pages.green",
  indigo: "ui.pages.indigo",
  rose: "ui.pages.rose",
  sky: "ui.pages.blue",
  teal: "ui.pages.teal",
  violet: "ui.pages.violet",
} as const satisfies Record<AgentColor, string>;

// The eight colors and one of the person's own.
export function ColorPicker({
  agent,
  patch,
}: {
  agent: Pick<Agent, "color" | "customColor">;
  patch: Patch;
}): ReactNode {
  const { color, customColor } = agent;
  const own: CSSProperties & { "--agent"?: string } =
    customColor === undefined ? {} : { "--agent": customColor };
  return (
    <div className="swatches">
      {AGENT_COLORS.map((c) => (
        <button
          aria-label={L(COLOR_NAME[c])}
          aria-pressed={customColor === undefined && color === c}
          className={`swatch c-${c} ${customColor === undefined && color === c ? "is-active" : ""}`}
          key={c}
          onClick={() => {
            patch({ color: c, customColor: undefined });
          }}
          type="button"
        />
      ))}
      <label
        className={`swatch swatch--custom ${customColor === undefined ? "" : "is-active"}`}
        style={own}
        title={L("ui.pages.anotherColor")}
      >
        <input
          aria-label={L("ui.pages.anotherColor")}
          onChange={(event) => {
            patch({ customColor: event.target.value });
          }}
          type="color"
          value={customColor ?? "#888888"}
        />
      </label>
    </div>
  );
}

function faceName({
  avatar,
  picture,
}: Pick<Agent, "picture" | "avatar">): string {
  if (picture !== undefined) {
    return L("ui.pages.picture");
  }
  return avatar && avatar.id !== FACE.id
    ? avatar.name
    : L("ui.pages.defaultFace");
}

// How an agent looks, in words: its color and its face (a drawn character's
// name, a picture, or the default).
export const lookSummary = (
  agent: Pick<Agent, "color" | "customColor" | "picture" | "avatar">
): [color: string, face: string] => [
  L(
    agent.customColor === undefined
      ? COLOR_NAME[agent.color]
      : "ui.pages.ownColor"
  ),
  faceName(agent),
];

// Flat, the default face is the plain square, which is no drawn character at
// all.
const wearing = (
  avatar: AvatarDefinition,
  avatarFinish?: AvatarFinish
): Pick<Agent, "avatar" | "avatarFinish"> => ({
  avatar: avatar.id === FACE.id && !avatarFinish ? undefined : avatar,
  avatarFinish,
});

// The finishes, plush first.
const FINISHES = [
  ["felt", "ui.pages.felt"],
  [undefined, "ui.pages.flat"],
  ["glass", "ui.pages.glass"],
] as const satisfies [AvatarFinish | undefined, string][];

function PictureInput({
  onError,
  onPicture,
  input,
}: {
  input?: RefObject<HTMLInputElement | null>;
  onError: (words: string) => void;
  onPicture: (picture: string) => void;
}): ReactNode {
  // What squarePicture takes: any size, cut to a square from the middle.
  const read = async (file: File): Promise<void> => {
    try {
      onPicture(await squarePicture(file));
    } catch (error) {
      onError(
        error instanceof PictureWontFitError
          ? error.message
          : L("ui.pages.thatImageDidntOpenTryAnother")
      );
    }
  };
  return (
    <input
      accept="image/png,image/jpeg,image/webp"
      hidden
      onChange={(event) => {
        const file = event.target.files?.[0];
        event.target.value = "";
        if (file) {
          void read(file);
        }
      }}
      ref={input}
      type="file"
    />
  );
}

// The face: a drawn character or a picture of the person's own (scaled down
// here). One at a time. `tile`: the upload is a "+" at the end of the faces
// (the new-agent screen) instead of a button under them. `pictures` off: no
// upload at all.
export function LookPicker({
  agent,
  patch,
  pictures = true,
  tile = false,
}: {
  agent: Pick<
    Agent,
    "name" | "color" | "customColor" | "picture" | "avatar" | "avatarFinish"
  >;
  patch: Patch;
  pictures?: boolean;
  tile?: boolean;
}): ReactNode {
  const [error, setError] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);
  const tipId = useId();
  const { avatarFinish, color, customColor, picture } = agent;
  const base = { color, customColor, name: agent.name || "?" };
  const chosen = agent.avatar ?? FACE;
  // The characters are shown, and picked, in the finish the agent has; from a
  // picture, in felt.
  const finish = picture === undefined ? avatarFinish : "felt";
  const upload = (
    <PictureInput
      input={fileInput}
      onError={setError}
      onPicture={(taken) => {
        setError("");
        patch({ avatar: undefined, picture: taken });
      }}
    />
  );
  return (
    <>
      <div className="looks">
        {[FACE, ...AVATARS].map((face) => (
          <button
            aria-label={
              face.id === FACE.id ? L("ui.pages.defaultFace2") : face.name
            }
            aria-pressed={picture === undefined && chosen.id === face.id}
            className={`look ${picture === undefined && chosen.id === face.id ? "is-active" : ""}`}
            key={face.id}
            onClick={() => {
              patch({ ...wearing(face, finish), picture: undefined });
            }}
            title={face.id === FACE.id ? L("ui.pages.defaultFace2") : face.name}
            type="button"
          >
            {/* Fur and glass are drawn by the graphics card: one of each below is enough, not a whole grid. */}
            <AgentAvatar
              agent={{
                ...base,
                ...wearing(face, finish === "felt" ? "felt" : undefined),
              }}
              size={30}
              still
            />
          </button>
        ))}
        {tile && picture !== undefined && (
          <span className="look is-active" title={L("ui.pages.yourPicture")}>
            <AgentAvatar agent={{ ...base, picture }} size={30} />
          </span>
        )}
        {pictures && tile && (
          <span className="look-add">
            <button
              aria-describedby={tipId}
              aria-label={L("ui.pages.uploadAnImage")}
              className="look look--add"
              onClick={() => fileInput.current?.click()}
              type="button"
            >
              <Icon name="plus" size={15} />
            </button>
            <span className="look-add__tip" id={tipId} role="tooltip">
              <strong>{L("ui.pages.uploadAnImage")}</strong>
              {L("ui.pages.pngJpgOrWebpAnySizeItUses")}
            </span>
            {upload}
          </span>
        )}
      </div>
      {picture === undefined && (
        <>
          <span className="field__label">{L("ui.pages.finish")}</span>
          <div aria-label={L("ui.pages.finish")} className="looks" role="group">
            {FINISHES.map(([made, label]) => (
              <button
                aria-label={L(label)}
                aria-pressed={avatarFinish === made}
                className={`look ${avatarFinish === made ? "is-active" : ""}`}
                key={label}
                onClick={() => {
                  patch(wearing(chosen, made));
                }}
                title={L(label)}
                type="button"
              >
                <AgentAvatar
                  agent={{ ...base, ...wearing(chosen, made) }}
                  size={30}
                />
              </button>
            ))}
          </div>
        </>
      )}
      {pictures && !tile && (
        <div className="row row--center">
          <label className="btn btn--sm">
            {L("ui.pages.uploadImage")}
            {upload}
          </label>
          {picture !== undefined && (
            <>
              <AgentAvatar agent={{ ...base, picture }} size={30} />
              <button
                className="btn btn--sm btn--ghost"
                onClick={() => {
                  patch({ picture: undefined });
                }}
                type="button"
              >
                {L("ui.pages.removeTheImage")}
              </button>
            </>
          )}
        </div>
      )}
      {error !== "" && <span className="field__error">{error}</span>}
    </>
  );
}
