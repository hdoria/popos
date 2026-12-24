// What Landlock leaves out (docs/adr/0012), for a program held to its folders
// by it: a seccomp filter, as `setpriv --seccomp-filter` takes it. The program
// shares the server's user, and an account's workspace may tell it to run a
// command, so here it
//  - starts no other program: a command it is told to run never does, and
//    nothing is left behind when it ends;
//  - signals nobody but itself, nor takes their processor or their limits: the
//    server and another account's program are its user's too;
//  - changes no file's mode, which would close the server's own to it. That
//    does nothing and says it went well: it sets the modes of its own files
//    too, and its folder is closed as it is.
interface Calls {
  // As the kernel names the processor.
  arch: number;
  // Every way to a mode: chmod, fchmod, fchmodat, fchmodat2, and an access
  // list, which setxattr, lsetxattr, fsetxattr and setxattrat can write.
  modes: readonly number[];
  // Starts a thread or a process, as its flags say.
  clone: number;
  // Those that say first whose they are: kill, tgkill and prlimit64.
  aimed: readonly number[];
  // fork and vfork; tkill, rt_sigqueueinfo, rt_tgsigqueueinfo and
  // pidfd_send_signal; setpriority, ioprio_set, sched_setparam,
  // sched_setscheduler, sched_setaffinity and sched_setattr.
  never: readonly number[];
  // Can have the kernel signal another process, as their second word says.
  fcntl: number;
  ioctl: number;
}

const CALLS: Readonly<Record<string, Calls>> = {
  arm64: {
    aimed: [129, 131, 261],
    arch: 0xc0_00_00_b7,
    clone: 220,
    fcntl: 25,
    ioctl: 29,
    modes: [52, 53, 452, 5, 6, 7, 463],
    never: [130, 138, 240, 424, 140, 30, 118, 119, 122, 274],
  },
  x64: {
    aimed: [62, 234, 302],
    arch: 0xc0_00_00_3e,
    clone: 56,
    fcntl: 72,
    ioctl: 16,
    modes: [90, 91, 268, 452, 188, 189, 190, 463],
    never: [57, 58, 200, 129, 297, 424, 141, 251, 142, 144, 203, 314],
  },
};
// These could make any call out of the filter's sight, or hide its flags. What
// is told there is no clone3 asks clone.
const IO_URING_SETUP = 425;
const CLONE3 = 435;
// The other way to number the calls of an x64 processor.
const X32 = 0x40_00_00_00;
const THREAD = 0x1_00_00;
// F_SETOWN, F_SETSIG and F_SETOWN_EX; FIOSETOWN and SIOCSPGRP.
const OWNERS = [8, 10, 15];
const SOCKET_OWNERS = [0x89_01, 0x89_02];

const LOAD = 0x20;
const JUMP = 0x05;
const IF_EQUAL = 0x15;
const IF_AT_LEAST = 0x35;
const IF_HAS = 0x45;
const RETURN = 0x06;
const NUMBER_AT = 0;
const ARCH_AT = 4;
const FIRST_AT = 16;
const SECOND_AT = 24;
const FAILS = 0x00_05_00_00;
const ENDS = {
  allowed: 0x7f_ff_00_00,
  done: FAILS,
  noSuchCall: FAILS + 38,
  refused: FAILS + 1,
};
type End = keyof typeof ENDS;

// The process it is for and that one's group, known only once it runs.
type Its = "group" | "pid";
interface Step {
  code: number;
  value: number | Its;
  // Where it goes on when that holds. The next step otherwise.
  goes?: End | "clone" | "fcntl" | "ioctl" | "whose";
  at?: Step["goes"];
}

const equal = (value: Step["value"], goes: Step["goes"]): Step => ({
  code: IF_EQUAL,
  goes,
  value,
});
const go = (goes: End): Step => ({ code: JUMP, goes, value: 0 });
const load = (value: number, at?: Step["at"]): Step => ({
  at,
  code: LOAD,
  value,
});
const end = (at: End): Step => ({ at, code: RETURN, value: ENDS[at] });

function stepsOf(calls: Calls): Step[] {
  return [
    load(NUMBER_AT),
    { code: IF_AT_LEAST, goes: "noSuchCall", value: X32 },
    equal(IO_URING_SETUP, "noSuchCall"),
    equal(CLONE3, "noSuchCall"),
    ...calls.modes.map((call) => equal(call, "done")),
    ...calls.never.map((call) => equal(call, "refused")),
    ...calls.aimed.map((call) => equal(call, "whose")),
    equal(calls.clone, "clone"),
    equal(calls.fcntl, "fcntl"),
    equal(calls.ioctl, "ioctl"),
    go("allowed"),
    load(FIRST_AT, "clone"),
    { code: IF_HAS, goes: "allowed", value: THREAD },
    go("refused"),
    load(FIRST_AT, "whose"),
    ...([0, "pid", "group"] as const).map((its) => equal(its, "allowed")),
    go("refused"),
    load(SECOND_AT, "fcntl"),
    ...OWNERS.map((command) => equal(command, "refused")),
    go("allowed"),
    load(SECOND_AT, "ioctl"),
    ...SOCKET_OWNERS.map((command) => equal(command, "refused")),
    end("allowed"),
    end("refused"),
    end("noSuchCall"),
    end("done"),
  ];
}

const octal = (bytes: Buffer): string =>
  [...bytes].map((b) => `\\${b.toString(8).padStart(3, "0")}`).join("");

// As the format of a shell's `printf`, which is given the process's number and
// its group's, four bytes each, for its two `%b`. Undefined for a processor it
// doesn't know.
export function callFilter(cpu: string = process.arch): string | undefined {
  const calls = CALLS[cpu];
  if (calls === undefined) {
    return undefined;
  }
  const steps = stepsOf(calls);
  // Jumps are counted from the step after.
  const far = (from: number, goes: Step["goes"]): number =>
    goes === undefined ? 0 : steps.findIndex((s) => s.at === goes) - from - 1;
  const written = ({ code, goes, value }: Step, i: number): string => {
    const bytes = Buffer.alloc(8);
    bytes.writeUInt16LE(code, 0);
    if (code === JUMP) {
      bytes.writeUInt32LE(far(i, goes), 4);
      return octal(bytes);
    }
    bytes.writeUInt8(far(i, goes), 2);
    if (typeof value === "string") {
      return `${octal(bytes.subarray(0, 4))}%b`;
    }
    bytes.writeUInt32LE(value, 4);
    return octal(bytes);
  };
  const arch = Buffer.alloc(24);
  arch.writeUInt16LE(LOAD, 0);
  arch.writeUInt32LE(ARCH_AT, 4);
  arch.writeUInt16LE(IF_EQUAL, 8);
  arch.writeUInt8(1, 10);
  arch.writeUInt32LE(calls.arch, 12);
  arch.writeUInt16LE(RETURN, 16);
  arch.writeUInt32LE(ENDS.noSuchCall, 20);
  return octal(arch) + steps.map(written).join("");
}
