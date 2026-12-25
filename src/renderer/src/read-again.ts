import { NoAnswer } from "./rpc-errors";

// A read the network lost is asked for again by itself, after each of these. A
// Wi-Fi that changes, or a container that comes up beside the server, drops
// every request under way, and the next one goes through.
const AGAIN_MS = [1000, 3000, 9000];

// How long to wait before asking again, with `lost` reads lost before this one.
// Nothing after a refusal, or after the last of them.
export const againIn = (error: unknown, lost: number): number | undefined =>
  error instanceof NoAnswer ? AGAIN_MS[lost] : undefined;

// Reads until an answer comes. Each failure is told: whether the read is asked
// for again, how many were lost before it, and why. Only for what changes
// nothing: a change that got no answer may have been made. Returns what stops
// it, and drops an answer still to come.
export const readAgain = <Found>(
  read: () => Promise<Found>,
  came: (found: Found) => void,
  failed: (again: boolean, lost: number, reason: unknown) => void
): (() => void) => {
  let live = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const start = async (lost: number): Promise<void> => {
    try {
      await ask(lost);
    } catch (error) {
      failed(false, lost, error);
    }
  };
  const ask = async (lost: number): Promise<void> => {
    let found: Found;
    try {
      found = await read();
    } catch (error) {
      if (!live) {
        return;
      }
      const wait = againIn(error, lost);
      failed(wait !== undefined, lost, error);
      if (wait !== undefined) {
        timer = setTimeout(() => {
          void start(lost + 1);
        }, wait);
      }
      return;
    }
    if (live) {
      came(found);
    }
  };
  void start(0);
  return () => {
    live = false;
    clearTimeout(timer);
  };
};
