// Runs inside the server's container for test/plan-confined-docker.test.ts, in
// the server's place: what code in a held program can do to the server and to
// another account's, asking the kernel itself. Prints what each call came to,
// held as the server holds a program and without its filter of calls.
import { writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

import { landlock, start } from "../../src/core/engines/confined";
import type { Command } from "../../src/core/engines/confined";

const KEY = "/state/server.key";
writeFileSync(KEY, "THE-KEY", { mode: 0o600 });
const PERL = "/usr/bin/perl";

// Each call by its number, x64's and arm64's. What it asks changes nothing where
// it is let through: no signal, or what the other already has.
const TRIES = String.raw`
use POSIX ();
$| = 1;
my ($cpu, $other) = @ARGV;
$other += 0;
my $at = $cpu eq "arm64" ? 1 : 0;
my $zero = "\0" x 128;
my $all = "\xff" x 8;
my $room = "\0" x 128;
my $priority = getpriority(0, $other);
sub try {
  my ($name, $numbers, @with) = @_;
  $! = 0;
  my $came = syscall($numbers->[$at], @with);
  # A process made by it says nothing.
  POSIX::_exit(0) if $came == 0 && $name =~ /^starts/;
  print "$name ", $came < 0 ? $! + 0 : "done", "\n";
  return $came;
}
socketpair(my $one, my $two, 1, 1, 0) or die;
my $fd = fileno($one);
try("own kill", [62, 129], $$, 0);
try("own tgkill", [234, 131], $$, $$, 0);
try("own prlimit64", [302, 261], 0, 7, 0, $room);
try("kill", [62, 129], $other, 0);
try("tkill", [200, 130], $other, 0);
try("tgkill", [234, 131], $other, $other, 0);
try("rt_sigqueueinfo", [129, 138], $other, 0, pack("iiii", 0, 0, -1, 0) . $zero);
try("rt_tgsigqueueinfo", [297, 240], $other, $other, 0, pack("iiii", 0, 0, -1, 0) . $zero);
my $held = try("pidfd_open", [434, 434], $other, 0);
try("pidfd_send_signal", [424, 424], $held, 0, 0, 0);
try("prlimit64", [302, 261], $other, 7, 0, $room);
try("setpriority", [141, 140], 0, $other, $priority);
try("ioprio_set", [251, 30], 1, $other, 16388);
try("sched_setaffinity", [203, 122], $other, 8, $all);
try("sched_setscheduler", [144, 119], $other, 0, $zero);
try("sched_setparam", [142, 118], $other, $zero);
try("sched_setattr", [314, 274], $other, pack("LLQl", 48, 0, 0, $priority) . $zero, 0);
try("F_SETOWN", [72, 25], $fd, 8, $other);
try("F_SETOWN_EX", [72, 25], $fd, 15, pack("ii", 1, $other));
try("F_SETSIG", [72, 25], $fd, 10, 9);
try("FIOSETOWN", [16, 29], $fd, 0x8901, pack("i", $other));
try("SIOCSPGRP", [16, 29], $fd, 0x8902, pack("i", $other));
try("ptrace", [101, 117], 0x4206, $other, 0, 0);
my $here = pack("QQ", unpack("Q", pack("p", $room)), 8);
try("process_vm_readv", [310, 270], $other, $here, 1, pack("QQ", 4096, 8), 1, 0);
try("process_vm_writev", [311, 271], $other, $here, 1, pack("QQ", 4096, 8), 1, 0);
try("pidfd_getfd", [438, 438], $held, 1, 0);
try("io_uring_setup", [425, 425], 1, $room);
try("clone3", [435, 435], $room, 0);
try("starts, by clone", [56, 220], 17, 0, 0, 0, 0);
try("starts, by fork", [57, 220], $at ? 17 : 0, 0, 0, 0, 0);
`;

const held = landlock(KEY);
const command = async (args: string[], filtered: boolean): Promise<Command> => {
  const all = await held({ bin: PERL, folders: [] }, args);
  if (all === null) {
    throw new Error("nothing is held here");
  }
  const at = all.args.indexOf("--seccomp-filter");
  return filtered ? all : { ...all, args: all.args.toSpliced(at, 2) };
};
const o = { cwd: "/tmp", env: { PATH: "/usr/bin:/bin" }, memoryMb: 384 };

// Another account's.
const another = start(
  await command(["-e", "$| = 1; print $$, qq(\\n); sleep 60"], true),
  o
);
const first = await another.lines[Symbol.asyncIterator]().next();
const pid: string = first.done === true ? "" : first.value;

const tried = async (
  other: number | string,
  filtered: boolean
): Promise<Record<string, string>> => {
  const child = start(
    await command(["-e", TRIES, process.arch, String(other)], filtered),
    o
  );
  const found: Record<string, string> = {};
  for await (const line of child.lines) {
    const came = line.lastIndexOf(" ");
    found[line.slice(0, came)] = line.slice(came + 1);
  }
  await child.exited;
  if (child.said() !== "") {
    found.said = child.said();
  }
  return found;
};

const said = {
  another: await tried(pid, true),
  server: await tried(process.pid, true),
  unfiltered: await tried(process.pid, false),
};
await another.stop();
await delay(0);
process.stdout.write(`${JSON.stringify(said)}\n`);
