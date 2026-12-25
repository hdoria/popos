import { useState } from "react";

import { L } from "../../shared/lang";
import { toast } from "./store";

// Whether this text was copied, and what copies it. Where the browser doesn't
// let a page copy, it says to select the text.
export function useCopy(text: string): [boolean, () => void] {
  const [copied, setCopied] = useState(false);
  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      toast(L("ui.harnessKeys.couldntCopySelectTheText"));
    }
  };
  return [
    copied,
    () => {
      void copy();
    },
  ];
}
