/// <reference types="vite/client" />
import type { ErrorInfo } from "react";

// A screen that failed gives way to a message (ScreenGuard.tsx) and is still an
// error of the page. In development, React's own report also says which
// component it was.
export const tellCaughtError = (
  error: unknown,
  { componentStack }: ErrorInfo
): void => {
  reportError(error);
  if (import.meta.env.DEV) {
    // oxlint-disable-next-line no-console -- for whoever is developing the screen
    console.error(`The error was caught in:${componentStack ?? ""}`);
  }
};
