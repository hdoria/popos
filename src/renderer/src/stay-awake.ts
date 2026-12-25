// Keeps the screen on while this page needs it: a phone that locks its screen
// lets go of the page's microphone.
export function stayAwake(): () => void {
  let over = false;
  const held = new Set<WakeLockSentinel>();
  const hold = async (): Promise<void> => {
    // The browser lets go of it whenever the page is out of sight.
    if (document.hidden || !("wakeLock" in navigator)) {
      return;
    }
    try {
      const lock = await navigator.wakeLock.request("screen");
      if (over) {
        await lock.release();
      } else {
        held.add(lock);
      }
    } catch {
      // Refused, as with the battery low: the screen locks as it always does.
    }
  };
  const seen = (): void => {
    void hold();
  };
  document.addEventListener("visibilitychange", seen);
  seen();
  return () => {
    over = true;
    document.removeEventListener("visibilitychange", seen);
    for (const lock of held) {
      void lock.release();
    }
  };
}
