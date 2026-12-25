// Whether there is room for one more opening, and how long a line may keep bytes
// that do not leave. A turn ends once an opening is compressed, so what is ready
// and not yet sent is what the server's memory depends on after it: these rules
// are all that decides, from the bytes unsent for everyone and for the person.

export interface Room {
  // Above this nobody's opening is read.
  hardBytes: number;
  // How many people's shares the soft ceiling is.
  shares: number;
  // Above this only someone with nothing unsent gets an opening. From half of
  // it, a person with more than their share of it unsent waits.
  softBytes: number;
  // How long a line may have bytes to send with none leaving, when its person
  // waits on these rules or everyone does.
  stallHeldMs: number;
  // The same otherwise.
  stallMs: number;
}

const MB = 1024 * 1024;

export const OPENING_ROOM: Room = {
  // Measured in the default container (1 CPU, 1 GB): reading two openings at
  // once peaks near 480 MB, and each line that sleeps keeps about 4 MB more in
  // the system's own buffers, which nothing here can count. 256 MB of unsent
  // bytes on top of the first leaves about 280 MB for the second, and nothing
  // for the processes that read pages and files (reader-process.ts, up to
  // 384 MB each, two at once), which these numbers do not take into account.
  hardBytes: 256 * MB,
  shares: 8,
  softBytes: 128 * MB,
  // The system takes bytes for a slow connection in bursts, measured 15 s
  // apart at 1 Mbit/s and 69 s apart at 160 kbit/s.
  stallHeldMs: 20_000,
  stallMs: 90_000,
};

// Whether this person's next opening may be read now.
export const mayOpen = (
  unsent: number,
  theirs: number,
  room: Room = OPENING_ROOM
): boolean => {
  if (unsent >= room.hardBytes) {
    return false;
  }
  if (unsent >= room.softBytes) {
    return theirs === 0;
  }
  if (unsent >= room.softBytes / 2) {
    return theirs < room.softBytes / room.shares;
  }
  return true;
};

// How long a line of this person may have bytes to send with none leaving.
// `waits`: whether an opening of theirs is in line.
export const stallFor = (
  unsent: number,
  theirs: number,
  waits: boolean,
  room: Room = OPENING_ROOM
): number =>
  unsent >= room.softBytes || (waits && !mayOpen(unsent, theirs, room))
    ? room.stallHeldMs
    : room.stallMs;
