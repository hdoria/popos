import { NoAnswer } from "./rpc-errors";

// A read the network lost is asked for again by itself, after each of these. A
// Wi-Fi that changes, or a container that comes up beside the server, drops
// every request under way, and the next one goes through.
const AGAIN_MS = [1000, 3000, 9000];

// How long to wait before asking again, with `lost` reads lost before this one.
// Nothing when the server did answer, or after the last of them.
export const againIn = (error: unknown, lost: number): number | undefined =>
  error instanceof NoAnswer ? AGAIN_MS[lost] : undefined;

// Reads until an answer comes, saying each one lost. Only for what changes
// nothing: a change that got no answer may have been made. Returns what stops it.
export const readAgain = <Found>(
  read: () => Promise<Found>,
  came: (found: Found) => void,
  failed: () => void
): (() => void) => {
  let live = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const start = (lost: number): void => {
    ask(lost).catch(failed);
  };
  const ask = async (lost: number): Promise<void> => {
    let found: Found;
    try {
      found = await read();
    } catch (error) {
      if (!live) {
        return;
      }
      failed();
      const wait = againIn(error, lost);
      if (wait !== undefined) {
        timer = setTimeout(() => {
          start(lost + 1);
        }, wait);
      }
      return;
    }
    if (live) {
      came(found);
    }
  };
  start(0);
  return () => {
    live = false;
    clearTimeout(timer);
  };
};
