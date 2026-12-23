// What Landlock leaves out (docs/adr/0012): a program held to its folders by it
// can still change the mode of any file of the server's user, and so close the
// server's own to it. This is a seccomp filter, as `setpriv --seccomp-filter`
// takes it, under which every such call does nothing and says it went well: the
// program sets the modes of its own files too, and its folder is closed as it
// is.
interface Calls {
  // As the kernel names the processor.
  arch: number;
  // Every way to a mode: chmod, fchmod, fchmodat, fchmodat2, and an access
  // list, which setxattr, lsetxattr, fsetxattr and setxattrat can write.
  modes: readonly number[];
}

const CALLS: Readonly<Record<string, Calls>> = {
  arm64: { arch: 0xc0_00_00_b7, modes: [52, 53, 452, 5, 6, 7, 463] },
  x64: { arch: 0xc0_00_00_3e, modes: [90, 91, 268, 452, 188, 189, 190, 463] },
};
// It could make those calls out of the filter's sight.
const IO_URING_SETUP = 425;
// The other way to number the calls of an x64 processor.
const X32 = 0x40_00_00_00;

const LOAD = 0x20;
const IF_EQUAL = 0x15;
const IF_AT_LEAST = 0x35;
const RETURN = 0x06;
const NUMBER_AT = 0;
const ARCH_AT = 4;
const ALLOWED = 0x7f_ff_00_00;
const DONE = 0x00_05_00_00;
const NO_SUCH_CALL = DONE + 38;

function step(code: number, value: number, yes = 0, no = 0): Buffer {
  const bytes = Buffer.alloc(8);
  bytes.writeUInt16LE(code, 0);
  bytes.writeUInt8(yes, 2);
  bytes.writeUInt8(no, 3);
  bytes.writeUInt32LE(value, 4);
  return bytes;
}

// Undefined for a processor it doesn't know.
export function modeFilter(cpu: string = process.arch): Buffer | undefined {
  const calls = CALLS[cpu];
  if (calls === undefined) {
    return undefined;
  }
  const { arch, modes } = calls;
  // Jumps are counted from the step after: all of these end at the last three.
  const n = modes.length;
  return Buffer.concat([
    step(LOAD, ARCH_AT),
    step(IF_EQUAL, arch, 0, n + 4),
    step(LOAD, NUMBER_AT),
    step(IF_AT_LEAST, X32, n + 2),
    step(IF_EQUAL, IO_URING_SETUP, n + 1),
    ...modes.map((call, i) => step(IF_EQUAL, call, n - i + 1)),
    step(RETURN, ALLOWED),
    step(RETURN, NO_SUCH_CALL),
    step(RETURN, DONE),
  ]);
}
