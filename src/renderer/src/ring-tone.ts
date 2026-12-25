// The sound of being called: two short notes, every few seconds, until stopped,
// or for as long as a call rings: without the server, nobody says it ended. A
// browser stays silent until the page is clicked.
import { CALLS } from "../../shared/calls";

const EVERY_MS = 3000;
const NOTES = [
  { hz: 659, startsAt: 0 },
  { hz: 523, startsAt: 0.28 },
];

function play(context: AudioContext): void {
  for (const { hz, startsAt } of NOTES) {
    const at = context.currentTime + startsAt;
    const note = context.createOscillator();
    const volume = context.createGain();
    note.frequency.value = hz;
    volume.gain.setValueAtTime(0.0001, at);
    volume.gain.exponentialRampToValueAtTime(0.15, at + 0.03);
    volume.gain.exponentialRampToValueAtTime(0.0001, at + 0.5);
    note.connect(volume).connect(context.destination);
    note.start(at);
    note.stop(at + 0.55);
  }
}

async function wake(context: AudioContext): Promise<void> {
  try {
    await context.resume();
  } catch {
    // It was closed meanwhile.
  }
}

export function ringTone(): (() => void) | undefined {
  if (!("AudioContext" in window)) {
    return undefined;
  }
  const context = new AudioContext();
  const ring = (): void => {
    if (context.state === "running") {
      play(context);
    } else {
      void wake(context);
    }
  };
  ring();
  const again = setInterval(ring, EVERY_MS);
  const enough = setTimeout(() => {
    clearInterval(again);
  }, CALLS.ringMs);
  return () => {
    clearInterval(again);
    clearTimeout(enough);
    void context.close();
  };
}
