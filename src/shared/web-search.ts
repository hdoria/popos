// The installation's key at the service its agents search the web with (docs/adr/0018-paginas-da-web.md), as the owner
// and administrators read it: never the key, only how it ends.
import type { AiConnectionState } from "./ai-providers";

// The company the text of a search goes to. A screen says it before anyone turns searching on.
export const SEARCH_SERVICE = "Exa";

export interface WebSearchKey {
  checkedAt: number;
  last4: string;
  // Only `ready` searches.
  state: AiConnectionState;
}

export interface WebSearchSettings {
  key: WebSearchKey | null;
}
