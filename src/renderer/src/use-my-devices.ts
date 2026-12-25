import { useState } from "react";

import { inLang, L, LANGS } from "../../shared/lang";
import type { Device } from "../../shared/types";
import { myDevices, removeDevice } from "./store";
import { useReadAgain } from "./use-read-again";

export interface DeviceList {
  // Undefined until the list is read, which is not the same as empty.
  devices: Device[] | undefined;
  // Only while the list couldn't be read: asks for it again.
  retry: (() => void) | undefined;
  // Signs one out. Rejects with why it didn't, for the page to say.
  disconnect: (id: string) => Promise<void>;
}

// The server refused because that device is out already. The refusal has no code
// of its own, only its words, and they come in the server's language, which may
// not be this page's.
const alreadyOut = (error: unknown): boolean =>
  error instanceof Error &&
  LANGS.some(
    (code) =>
      error.message ===
      inLang(code, () => L("shared.devices.alreadyDisconnected"))
  );

// My devices, for each page that lists them: read when it opens, each time
// `when` changes, and after each try to sign one out. One that is out leaves
// the list at once, even if that read is lost; signed in again, it comes back
// under another id. When nobody answered, only the read can tell.
export function useMyDevices(when: unknown): DeviceList {
  const { found, retry, said } = useReadAgain(myDevices, when);
  const [out, setOut] = useState<string[]>([]);
  const left = (id: string): void => {
    setOut((ids) => [...ids, id]);
  };
  const disconnect = async (id: string): Promise<void> => {
    try {
      await removeDevice(id);
    } catch (error) {
      if (alreadyOut(error)) {
        left(id);
      }
      retry();
      throw error;
    }
    left(id);
    retry();
  };
  return {
    devices: found?.filter((d) => !out.includes(d.id)),
    disconnect,
    retry: said ? retry : undefined,
  };
}
