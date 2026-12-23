// A provider's key, typed here and never shown again (AiProviders.tsx): for a
// provider still to connect, from "Adicionar conta" (AiAccountDialog.tsx), or
// in place of the key one has.
import { useId, useState } from "react";
import type { ReactNode, SyntheticEvent } from "react";

import { AI_CATALOG } from "../../../shared/ai-providers";
import type { KeyProvider } from "../../../shared/ai-providers";
import { L } from "../../../shared/lang";
import { call } from "../rpc";
import { toast } from "../store";
import { message } from "./Invite";
import { Modal } from "./Modal";
import { Icon } from "./ui";

const failed = (e: unknown): void => {
  toast(message(e));
};

export const keyTitle = (fixed: KeyProvider | undefined): string =>
  fixed === undefined
    ? L("ui.aiProviders.connectTitle")
    : L("ui.aiProviders.replaceTitle", { provider: AI_CATALOG[fixed].name });

// `onBack`: to where the kind of account was chosen.
export function KeyForm({
  onBack,
  onClose,
  provider: fixed,
  providers,
}: {
  onBack?: () => void;
  onClose: () => void;
  provider: KeyProvider | undefined;
  providers: readonly KeyProvider[];
}): ReactNode {
  const [picked, setPicked] = useState(fixed ?? providers[0]);
  const [key, setKey] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const hint = useId();
  const save = async (e: SyntheticEvent): Promise<void> => {
    e.preventDefault();
    if (picked === undefined || key.trim() === "" || busy) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await call("connectAiProvider", { key: key.trim(), provider: picked });
      onClose();
    } catch (error_) {
      setError(message(error_));
      setBusy(false);
    }
  };
  return (
    <form
      onSubmit={(e) => {
        save(e).catch(failed);
      }}
    >
      {fixed === undefined && (
        <label className="field">
          <span className="field__label">{L("ui.aiProviders.provider")}</span>
          <select
            disabled={busy}
            onChange={(e) => {
              setPicked(providers.find((p) => p === e.target.value));
              setError(null);
            }}
            value={picked}
          >
            {providers.map((p) => (
              <option key={p} value={p}>
                {AI_CATALOG[p].name}
              </option>
            ))}
          </select>
        </label>
      )}
      <label className="field">
        <span className="field__label">{L("ui.aiProviders.key")}</span>
        <input
          aria-describedby={hint}
          autoComplete="off"
          autoFocus
          disabled={busy}
          onChange={(e) => {
            setKey(e.target.value);
            setError(null);
          }}
          spellCheck={false}
          type="password"
          value={key}
        />
        <span className="hint" id={hint}>
          {L("ui.aiProviders.keyHint")}
        </span>
      </label>
      {error !== null && (
        <p className="field__error" role="alert">
          {error}
        </p>
      )}
      <footer className="modal__foot row--wrap">
        {onBack !== undefined && (
          <button
            className="btn btn--ghost btn--sm"
            disabled={busy}
            onClick={onBack}
            type="button"
          >
            <Icon name="back" size={14} /> {L("ui.connections.back")}
          </button>
        )}
        <span className="grow" />
        <button
          className="btn btn--ghost btn--sm"
          onClick={onClose}
          type="button"
        >
          {L("ui.dialogs.cancel")}
        </button>
        <button
          className="btn btn--primary btn--sm"
          disabled={busy || key.trim() === ""}
          type="submit"
        >
          {busy ? L("ui.aiProviders.checking") : L("ui.aiProviders.save")}
        </button>
      </footer>
    </form>
  );
}

// Another key for a provider that has one.
export const KeyDialog = ({
  onClose,
  provider,
}: {
  onClose: () => void;
  provider: KeyProvider;
}): ReactNode => (
  <Modal onClose={onClose} title={keyTitle(provider)}>
    <KeyForm onClose={onClose} provider={provider} providers={[provider]} />
  </Modal>
);
