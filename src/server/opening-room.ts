// Whether there is room for one more opening, and how long a line may keep bytes
// that do not leave. A turn ends once an opening is compressed, so what is ready
// and not yet sent is what the server's memory depends on after it: these rules
// are all that decides, from the bytes unsent for everyone and for the person.

export interface Room {
  // What a call that runs counts for on its line until its answer is there:
  // how large that will be, nobody knows before.
  callBytes: number;
  // How many pages are downloaded at a time, or wait downloaded for their turn
  // to be opened, for the whole server, and one for each person at most. Each
  // is a process beside the turns.
  downloadsAtOnce: number;
  // Above this nobody's opening is read.
  hardBytes: number;
  // From this much on one line, unsent or still to come from the calls that
  // run, that line's next call waits for some of it to leave. Every other line
  // goes on.
  lineBytes: number;
  // With this many calls of one line waiting so, the line is ended at its
  // next: what the calls came with is held for them, and counted nowhere.
  lineCalls: number;
  // A call that waited this long is not run when its line has room again: it
  // is told to try again.
  lineWaitMs: number;
  // All the calls that wait on one line may hold, as the size their bodies
  // had when they came. One that would take them over it ends the line.
  lineWaitingBytes: number;
  // How long a page or file waits to be read before its person is told that
  // the readers are busy.
  readerWaitMs: number;
  // From this much unsent no page or file is read, whoever has it.
  readersAloneBelowBytes: number;
  // From this much unsent, with nobody counted for more than their share, no
  // page or file is read: a reader is a process of its own, and the memory it
  // takes is not in these counts. The server reads one at a time
  // (document-reader.ts). What someone has over their share is let pass only
  // for a reader with no other process beside it.
  readersBelowBytes: number;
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
  // The longest text an answer is made of, a message or a wiki page
  // (rpc-shapes.ts). Most answers are far smaller, so this lets 32 calls run at
  // once on a line, and 17 behind the largest opening. The app makes a few.
  callBytes: MB,
  // Measured: such a process takes 40 MB of its own, and 74 MB with the largest
  // page it takes. A site can make it take more, until it is ended at
  // `READER_LIMITS.downloadMb` (reader-process.ts), which counts what it shares
  // with the server too. After many openings the default container has about
  // 100 MB left beside the reader of a large file (`readersBelowBytes`): room
  // for one.
  downloadsAtOnce: 1,
  // Measured in the default container (1 CPU, 1 GB): reading two openings at
  // once peaks near 480 MB, and each line that sleeps keeps about 4 MB more in
  // the system's own buffers, which nothing here can count. 256 MB of unsent
  // bytes on top of the first leaves about 280 MB for the second, and nothing
  // for the processes that read pages and files (reader-process.ts, up to
  // 384 MB each, one at a time on the server), which these numbers do not
  // take into account: `readersBelowBytes` is what keeps the two apart.
  hardBytes: 256 * MB,
  // Twice the largest opening measured as it waits to be sent (15 MB, for a
  // person who reads every conversation), so a line with one opening on its
  // way never reaches it.
  lineBytes: 32 * MB,
  // A page waits for its opening before it calls much: more than this is not
  // a page that waits.
  lineCalls: 16,
  // Half of what a phone app waits for a call (60 s): what it gave up is not
  // done behind its back.
  lineWaitMs: 30_000,
  // A call may come with a file, about 21 MB at most. Sixteen of them were
  // more than the line's own ceiling; this is a quarter of it.
  lineWaitingBytes: 8 * MB,
  // As long as a reading itself may take once it has started.
  readerWaitMs: 20_000,
  // One person's openings leave up to 79 MB: the last of them, 15 MB at most,
  // starts under 64 MB (`mayOpen`). Worked out from what was measured, not
  // measured itself: these 32 MB are less than the process that a reader alone
  // does not have beside it (`downloadsAtOnce`, 40 MB or more), so the server and
  // its readers take no more than they do under `readersBelowBytes`.
  readersAloneBelowBytes: 96 * MB,
  // After many openings the server keeps part of their memory for a while,
  // and a reader of a large file takes up to 320 MB beside it, measured. With
  // no more than this unsent, one reading at a time and no second opening read
  // meanwhile (they take the same turns), the default container of 1 GB holds
  // them, and one page being downloaded beside them (`downloadsAtOnce`).
  readersBelowBytes: 64 * MB,
  shares: 8,
  softBytes: 128 * MB,
  // The system takes bytes for a slow connection in bursts, measured 15 s
  // apart at 1 Mbit/s and 69 s apart at 160 kbit/s.
  stallHeldMs: 20_000,
  stallMs: 90_000,
};

// What one person may have unsent before it is held against them.
const shareOf = (room: Room): number => room.softBytes / room.shares;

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
    return theirs < shareOf(room);
  }
  return true;
};

// Whether a page or file may be read now. `unsentOf`: what each person has.
// `alone`: whether its reader would have no other reader's process beside it.
// A person counts for no more than their share, so the openings one has on slow
// lines do not keep everyone else's files from being read. The memory still
// decides: from `readersAloneBelowBytes` on nobody's are, whoever holds it.
export const mayRead = (
  unsentOf: Iterable<number>,
  alone: boolean,
  room: Room = OPENING_ROOM
): boolean => {
  let unsent = 0;
  let counted = 0;
  for (const theirs of unsentOf) {
    unsent += theirs;
    counted += Math.min(theirs, shareOf(room));
  }
  return (
    unsent < room.readersBelowBytes ||
    (alone &&
      counted < room.readersBelowBytes &&
      unsent < room.readersAloneBelowBytes)
  );
};

// Whether a line with this much unsent of its own, and this many of its calls
// running, gets its next call answered.
export const lineMayAnswer = (
  unsentOfLine: number,
  running: number,
  room: Room = OPENING_ROOM
): boolean => unsentOfLine + running * room.callBytes < room.lineBytes;

// One line, as the rule for its calls sees it.
export interface FullLine {
  end: () => void;
  ended: boolean;
  // Its calls that wait for some of its bytes to leave, and what they hold.
  less: (() => void)[];
  lessBytes: number;
  // Whether its device was disconnected: it is told nothing more.
  muted: boolean;
  // Whether its socket is: it closes a moment before the line ends, and what
  // it held counts as gone then.
  open: () => boolean;
  // How many of its calls run, their answers not yet counted as unsent.
  running: number;
  unsent: () => number;
}

// A call as that rule sees it: `go` runs it, `late` tells it to try again.
export interface WaitingCall {
  // Whether it runs whatever its line holds: what ends a session or a device
  // must not wait behind bytes that may never leave.
  atOnce?: boolean;
  // `done`: told once, when the answer is counted as unsent or never will be.
  go: (done: () => void) => void;
  late: () => void;
  // The size its body had when it came.
  size: number;
}

// Runs the call now, or when the line has little enough to send and to come.
// Never, if the line ends first, or is muted while the call waits. One that
// waited `lineWaitMs` is not run any more and is told so, by a clock of its
// own, since a line may have nothing leave: whoever made it may have given it
// up. What waits is held for it, so it is limited: a line is ended, and its
// page starts over, at `lineCalls` calls waiting or when one more would take
// what they hold over `lineWaitingBytes`. A call larger than that by itself
// never waits and runs at once: held, it would be what the limit is against,
// and ending the line for it would lose what its person sent.
// `at.since`: when the call began to wait.
export const whenLess = (
  line: FullLine,
  room: Room,
  call: WaitingCall,
  at: { now?: () => number; since?: number } = {}
): void => {
  const now = at.now ?? Date.now;
  if (line.ended || (at.since !== undefined && line.muted)) {
    return;
  }
  if (at.since !== undefined && now() - at.since >= room.lineWaitMs) {
    call.late();
    return;
  }
  if (
    call.atOnce === true ||
    call.size > room.lineWaitingBytes ||
    lineMayAnswer(line.unsent(), line.running, room)
  ) {
    line.running += 1;
    call.go(() => {
      line.running -= 1;
      letOn(line);
    });
    return;
  }
  if (
    line.less.length >= room.lineCalls ||
    line.lessBytes + call.size > room.lineWaitingBytes
  ) {
    line.end();
    return;
  }
  const since = at.since ?? now();
  const heldNoMore = (): void => {
    clearTimeout(clock);
    line.lessBytes -= call.size;
  };
  const look = (): void => {
    heldNoMore();
    whenLess(line, room, call, { now, since });
  };
  const clock = setTimeout(
    () => {
      line.less.splice(line.less.indexOf(look), 1);
      heldNoMore();
      if (!line.muted) {
        call.late();
      }
    },
    since + room.lineWaitMs - now()
  );
  clock.unref();
  line.lessBytes += call.size;
  line.less.push(look);
};

// The calls of a line that waited look again. Not while its socket is closed
// and the line has not ended yet: it holds nothing any more, and would run them.
export const letOn = (line: FullLine): void => {
  if (!line.ended && !line.open()) {
    return;
  }
  for (const look of line.less.splice(0)) {
    look();
  }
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
