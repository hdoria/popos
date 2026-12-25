# Agent computers

The runner gives agents an isolated place to run code, convert files and work on large spreadsheets. It is a separate program from the server. The [decision](adr/0016-computador-dos-agentes.md) explains the choices.

> The runner doesn't talk to a PopOS server yet, so agents can't use it. What exists is the isolated environment, its check and its proof.

## What it is made of

| Container | What it does | Network |
| --- | --- | --- |
| `link` | Checks the boxes and talks to them | The Compose project's own |
| `code-1`, `code-2` | Run code, one environment each | None |

Nothing in it holds the Docker socket. A box has Python with pandas, openpyxl and matplotlib, Node, LibreOffice, Poppler and SQLite. It can't install anything else, because it has no network.

A box shares the kernel with the machine, so keep the machine's kernel up to date. If that is not enough for you, run the runner on a machine of its own.

## Build and check

You need Docker with Compose, on Linux with cgroup v2.

On the machine, crashes can't go to another program. Ubuntu and some other systems send them to one that runs as root, outside the box, with data the code chooses. The check refuses the boxes until you turn that off:

```sh
echo 'kernel.core_pattern=core' | sudo tee /etc/sysctl.d/60-popos-runner.conf
sudo sysctl --system
```

This changes the whole machine: a program that crashes there, in a container or not, no longer makes a report.

If the value comes back after a restart, disable the service that sets it. On Ubuntu that is `apport`.

Then, from the root of the repository:

```sh
docker build --file docker/runner/Dockerfile --target link --tag popos-runner-link .
docker build --file docker/runner/Dockerfile --target code --tag popos-runner-code .
docker compose --file deploy/runner.yaml up --detach code-1 code-2
docker compose --file deploy/runner.yaml run --rm link
```

The last command says whether each box is closed, and exits with 1 if one isn't. A box that an agent is using says `in use`: it was checked when it was opened.

```
code 1: closed
code 2: it reaches: a way to the network, network interfaces
```

A box that isn't closed is never used. Don't mount a volume in a box: files in it would pass from one environment to the next, and the check refuses it. Don't give a box a device, or let it share processes or shared memory (`devices`, `pid`, `ipc`) with another container either: the check can't see all of those.

## Limits

Set these in the environment of `docker compose`:

| Variable            | Default | What it limits                              |
| ------------------- | ------- | ------------------------------------------- |
| `POPOS_CODE_CPUS`   | `1`     | Processors of each box                      |
| `POPOS_CODE_MEMORY` | `1g`    | Memory of each box, with the files it keeps |
| `POPOS_CODE_DISK`   | `512m`  | Files in `/work`                            |

A box also has at most 256 processes. A command runs for at most 10 minutes and an environment lasts at most 30. A file going in or out has at most 32 MB. When the machine is busy, the boxes get the processor last.

After an environment ends, its box comes back empty in about 10 seconds.

Compose also reads `POPOS_RUNNER`, the project's name (`popos-runner`), and `POPOS_RUNNER_LINK_IMAGE` and `POPOS_RUNNER_CODE_IMAGE`, the two images (`popos-runner-link` and `popos-runner-code`).

Don't change `security_opt` to a seccomp profile that allows more than Docker's own. The check sees that there is a filter, not what it lets through. On a machine without AppArmor, the check says so and accepts the box.

## The proof

`test/runner-docker.test.ts` builds the images, starts the published Compose file and tries, from inside a box, to reach another container, the internet and the metadata address, to become another user, to stop the box, and to use up its memory, processes and disk. It runs in CI on two kernels. To run it here:

```sh
RUNNER_PROOF=1 npx vitest run test/runner-docker.test.ts
```

## Where the code is

| File | What it does |
| --- | --- |
| `src/runner/box.ts` | Holds a box and runs what the link asks, as another user |
| `src/runner/boxes.ts` | The link's side: `open`, `run`, `put`, `get`, `close` |
| `src/runner/protocol.ts` | What the two say to each other, and its limits |
| `src/runner/probe.ts`, `closed.ts` | What a box reaches, and whether that is acceptable |

Node runs these files as they are, with no packages and no build. They import nothing from the rest of the repository.
