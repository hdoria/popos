// How an AI provider's key is kept (docs/adr/0010): sealed under the server's
// own key (sealing.ts), bound to the installation, the provider and the row.
import type { KeyProvider } from "../../shared/ai-providers";
import { sealer } from "./sealing";

export interface AiKeys {
  seal: (place: KeyPlace, key: string) => string;
  // Undefined when it was not sealed here: another server key, another row, or
  // a changed value.
  open: (place: KeyPlace, sealed: string) => string | undefined;
}

export interface KeyPlace {
  provider: KeyProvider;
  row: string;
}

export function aiKeys(serverKey: Buffer, installationId: string): AiKeys {
  const { open, seal } = sealer(
    serverKey,
    installationId,
    "ai provider keys v1"
  );
  return {
    open: ({ provider, row }, sealed) => open([provider, row], sealed),
    seal: ({ provider, row }, key) => seal([provider, row], key),
  };
}
