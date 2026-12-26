# Agent computers

The runner gives agents an isolated place to run code, convert files and work on large spreadsheets. It is a separate program from the server. The [decision](adr/0016-computador-dos-agentes.md) explains the choices.

> It is off until someone connects a runner and turns on the agents that may use it.

## What it is made of

| Container | What it does | Network |
| --- | --- | --- |
| `link` | Checks the boxes, and asks the server what to do | The Compose project's own |
| `code-1`, `code-2` | Run code, one environment each | None |

Nothing in it holds the Docker socket. A box has Python with pandas, openpyxl, python-docx, pypdf, matplotlib and requests, Node, curl, LibreOffice, Poppler and SQLite. It can't install anything else, because it has no network.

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
docker compose --file deploy/runner.yaml run --rm link node link.ts check
```

The last command says whether each box is closed, and exits with 1 if one isn't. A box that an agent is using says `in use`: it was checked when it was opened.

```
code 1: closed
code 2: it reaches: a way to the network, network interfaces
```

A box that isn't closed is never used. While the link is connected to a server, it checks such a box again every minute, and one that didn't answer too. Don't mount a volume in a box: files in it would pass from one environment to the next, and the check refuses it. Don't give a box a device, or let it share processes or shared memory (`devices`, `pid`, `ipc`) with another container either: the check can't see all of those.

## Connect it to a server

It needs a server [on PostgreSQL](server.md). The owner and administrators do this in **People and roles**, under **Agents' computer**:

1. Choose **Connect a computer** and give it a name. The page shows the runner's key once. The server keeps only its hash.
2. On the runner's machine, save the two lines the page shows in a file only you can read, such as `runner.env` with mode 600:

   ```sh
   POPOS_SERVER_URL=https://popos.example.com
   POPOS_RUNNER_KEY=popos-runner-...
   ```

   If the page warns that the program can't use the address, change it to the one people open, with `https`.

3. Start it:

   ```sh
   docker compose --env-file runner.env --file deploy/runner.yaml up --detach
   ```

4. On the page, choose **Test**. The server opens an environment, runs a small sum in it and closes it.
5. Turn on the agents that may use it.

A person also needs the permission to use the agents' computer (`use_computers`), which no member has until a [role](postgres-administration.md#permissions) gives it. The owner and administrators have it.

The link calls the server, so nothing has to reach the runner's machine. It uses `https`. It accepts `http` only for a name inside your network, such as `http://server:7337`, and it never follows a redirect. One link uses a key at a time: a second one with the same key waits. A server takes up to five runners.

If the server is behind a proxy, let requests to `/runner/` take 60 seconds and carry 33 MB. Caddy already does. In nginx, set `proxy_read_timeout` and `client_max_body_size`.

To see what the link says, run `docker compose --file deploy/runner.yaml logs link`. It never writes the key, a command or a file there.

| The page says | What to do |
| --- | --- |
| Not connected | See the link's log. A wrong key, a wrong address and a second link with the same key each have a line of their own |
| Not isolated | Run the check above on that machine. It says what each box reaches |
| An environment didn't answer the check | Wait a minute, since the link checks it again. If it stays so, see whether the box is running with `docker compose --file deploy/runner.yaml ps` |

When you update the server, build both images again from the same version and start the runner again. A server answers only a link that speaks as it does. To any other, the link's log says `The server doesn't answer. Trying again`.

## Who may use it

An agent uses a computer only while all of these hold: a runner is connected, an administrator turned it on for that agent, the person who asked has the permission and may see the agent, and agents aren't paused. The server checks all of it in the transaction that hands each step to the runner, and again every 5 seconds while the environment is open, between steps too. When one stops being true, the environment ends with everything in it.

The [history](postgres-administration.md) records who connected and removed a runner, who changed an agent's access, and each time an agent used one. It never records what was run.

## The network

A box never has a network of its own. An environment can be opened with a way out: an address inside the box (`127.0.0.1:3128`) whose bytes go to the link, over the folder the two share. The link decides, one connection at a time, whether it leads anywhere. The check of the boxes finds such a box as closed as any other.

> Nothing asks for it yet. An answer's computer opens without a way out, and no setting changes that.

For each connection:

1. The link asks the server. The server checks again [who may use the computer](#who-may-use-it), then the installation's [allowed destinations](postgres-destinations.md). If the person or the agent may no longer use it, the environment ends.
2. The link looks the name up once. When any address it gives is inside, the connection is refused. While the link can't find out where the server's own names lead, [nothing goes out](#when-nothing-goes-out).
3. The link connects to the address it checked, and never looks the name up again.

| Where the code wants to go | What happens |
| --- | --- |
| A site on the internet, on port 80 or 443 | It goes, unless the installation has a list and the site isn't in it |
| Another port | Refused, unless the list names it with the port |
| A private address, another container, the database, Tailscale, the cloud's metadata | Refused, whatever the list says, by address or by a name that leads there |
| The PopOS server, by the name the link calls and by the one people open | Refused, whatever the list says. So are the addresses those names lead to |
| Another public address of the runner's machine or of your network | It goes as to any site, unless you [name it](#the-machines-own-public-addresses) |
| A redirect | It is a new connection, so it is checked as one |

The programs in the box find the way out in their usual variables (`HTTPS_PROXY` and the like). curl, pip, npm, Python and Node read them. A program that doesn't has no network. Only TCP goes out: no UDP, and no ping.

| Limit of an environment | Value |
| --- | --- |
| Sent and received, together | About 1 GB, counted ten times a second. Past it, everything open is cut and nothing else goes |
| Connections at once | 32, with the ones that wait. Each carries one request of plain `http`, with up to 200 headers, and then it is closed |
| New connections | About 20 a second, 2 questions to the server at once. One that is over sooner holds its place for a tenth of a second |
| Time to connect | 10 seconds |

- **What isn't checked.** The link knows the site's name and nothing of what goes over `https`. A site that serves others from the same address can take the code to one of those. Over port 443 any protocol passes, not only the web's, so someone outside can keep a live terminal in the box while a script runs.
- **Whoever stops talking early.** A program that closes its side of the connection right after it asks, as `nc -N` does, may get a 502: the link takes it for one that left.
- **When the list changes.** A connection already open goes on until the script ends or the environment does. The next one follows the new list.
- **What stays.** Neither the link nor the server writes where the code went. The [team history](postgres-destinations.md#when-something-is-refused) has only what the installation's list refused: the site and never the path, each place once, and up to 10 for each environment.

### The machine's own public addresses

The link can't see which public addresses are the machine's. A connection to one of them comes from Docker's private network, so it may get past a firewall, or a rule of a service that trusts the local network, that would stop someone on the internet. Name those addresses, and any other public one of yours that trusts this machine, in the environment of `docker compose`:

```sh
POPOS_REFUSED_ADDRESSES=203.0.113.7, 2001:db8::/32
```

It takes addresses and ranges, never names. The link doesn't start with one it can't read.

### When nothing goes out

The link keeps the code from every address of the server, so it has to know them all. It looks up the server's two names, the one it calls and the one people open, both as its own machine does and by asking the name servers for IPv4 and IPv6. It believes the answers for half a minute.

- **One of the two questions fails** (SERVFAIL, REFUSED or no answer in time). Every connection gets a 502, and the next one asks again. A domain whose name servers always fail for IPv6 has no network in its computers until that is fixed. Saying that there is no IPv6 address isn't a failure.
- **The name servers can tell nothing of a name, and the link's machine knows it,** as with a name written only in its `/etc/hosts`. The network works. What the name servers said before, if anything, is still refused.

## In an answer

While it answers, the agent may write a bash script and get back what it printed. It uses this to add up a spreadsheet, read a document or check something by running it. No one approves a script: it runs in a place with no network, and nothing leaves it but what the agent reads and the files it attaches to its answer.

- **The files it gets.** Whoever writes the message ticks **Send the files to {name}**, for that message only. The option says what it covers. When every agent the message calls has a computer, that is any kind of file, up to what a message carries: 6 files, 5 MB each, 10 MB in all. They go to `/work`, under their own names. Pictures and PDFs also go to the AI provider itself, under [the rules they already had](postgres-agents.md#files-sent-to-an-agent). Of the others, the provider gets the names and what the script prints. With more than one such agent called, the option also says that only one at a time runs code, and that another answers without it meanwhile. When what they can open changes before the message goes, one of them is archived or taken out of the channel, or another that the message names is restored, the tick goes with it, on the screen and at the moment of sending, and a screen reader says why.
- **Ticked for pictures and PDFs only,** where the option says so because one of those agents has no computer, nothing goes to a computer, and the agents are told what they can't open.
- **How long it lasts.** The computer opens with the first script and ends with the answer. The next script of the same answer finds what the last one left. The next answer starts with an empty one, so to go on with a file, send it again.
- **The files it gives back.** With a script, the agent names the files to attach to its answer. The server takes them once the script ends well, and writes them with the message. An answer that never goes out leaves none. When a later script names the same file, the one before is dropped, even if the script fails or the new one can't be taken: the agent hears that it isn't attached, and it isn't. Whoever reads the message opens them, as with [any file an agent makes](postgres-agents.md#files-the-agent-makes), and they go when the conversation is deleted.
- **What can be attached.** Pictures (PNG, JPEG, GIF, WebP), PDFs, text (txt, md, csv, tsv, json, yaml, log) and Office files (docx, xlsx, pptx), when the bytes are what the name says. Web pages, programs and archives are refused under their own names. An Office file goes only when every part it lists, and what each is tied to, is one the server knows. So macros, controls, embedded objects and attached templates are refused, and so is a part it doesn't know. The agent is told why.
- **What isn't checked.** The server reads those lists, not what is inside. An Office file is an archive too: a part it doesn't list goes with it, and only comes out if someone unpacks it. A spreadsheet made there keeps its formulas and its links to other files and addresses, unlike one the agent writes without a computer. Open it with the care you would give a file from someone else.
- **What ends it before.** The person stops the answer, the answer runs out of time, the server stops, or [someone may no longer use it](#who-may-use-it).
- **One source.** An answer that ran a script reads no [connected service](postgres-connectors.md#in-an-answer) and no [web page](postgres-agents.md#reading-a-web-page), and one that read either runs nothing. A script goes with the wiki, documents and skills, never with a search of the person's notes or of earlier threads. An answer that starts over, because a page it had read was edited, forgets what it ran and counts as new. This keeps text from outside from choosing what runs, and what is in a file from going to a service.
- **No action by itself.** After a script, the agent can't propose a channel, a to-do, a routine, a page of the wiki or a document in that answer. It can still ask to change something in a connected service, which a person reads and approves. The card then says that code may have run before, since what is written in a file can shape what the agent asks for. Once decided it still says so, as what happened, and [so does the history](postgres-connectors.md#what-is-stored). It says so when this answer ran a script, and when another of the same conversation asked to run one, however long ago. A picture, a PDF or a web page the model read has [its own notice](postgres-connectors.md#approve-a-change). The card says nothing of what came from another conversation, through the person's notes, the wiki or a document.
- **Where it never runs.** Routines, new attempts at an answer, and answers to messages that called no one.
- **One for each person.** While an answer to someone has a computer open, their other answers don't get one, so nobody takes every box. This includes two agents called in the same message: the second is told that the computer is in use. Neither is told that it is this person's, since in a channel others would read that they have another conversation going.
- **When there is none.** With every box in use, or with the computer gone, the agent is told so and says it in the answer. The server never repeats a script.
- **What stays afterwards.** The box forgets everything. The server saves neither the script nor what it printed: both are in its memory while the answer is written, a few seconds more at most, and go to the AI provider as part of it. What the agent attaches or copies from there does stay, in its answer or in the arguments of what it asks of a connected service (`tool_approvals.args`).

| Limit | Value |
| --- | --- |
| Length of a script | 20,000 characters |
| Time of a script | 2 minutes, less when the answer has less left, at least 10 seconds |
| Output that goes back to the agent | 6,000 characters of each of the two streams. The middle of a longer one is left out |
| Files attached to an answer | 6, up to 5 MB each and 10 MB in all, as in any message. The agent is told of the ones there is no room for, and the script runs all the same |
| Scripts in an answer | They count as [lookups](postgres-agents.md#limits-of-an-answer-that-looks-things-up), 12 in all |

While a script runs, the person sees **Running code** beside the agent's name. The receipt of the round says `run_code`, never the script or what it printed. Migration `0094_agent_runs_code.sql` lets it, and keeps on the reply whether the person agreed to send any file.

## When the connection drops

If the server or the link goes away for 60 seconds, each ends what was open. The server never repeats a step by itself.

A [restored copy](postgres-restore.md#connecting-the-agents-computer-again) has no runner, and no agent has access.

## Remove it

**Remove** on the page ends the key and what is running there. Then stop the program on its machine:

```sh
docker compose --file deploy/runner.yaml down --volumes
```

### Going back to a version without it

A version from before this one doesn't start on a database that has its tables. [`update`](new-client.md#move-to-another-version) puts the database back when the new version doesn't open. After that, the way back is a [restore](backup.md#restore) of a backup made before the update, which loses what was written since. Nothing has to be taken out of the roles first. Stop the runner's program too: its key is no longer known.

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

`test/runner-docker.test.ts` builds the images, starts the published Compose file and tries, from inside a box, to reach another container, the internet and the metadata address, with and without a way out, to become another user, to stop the box, and to use up its memory, processes and disk. It runs in CI on two kernels. To run it here:

```sh
RUNNER_PROOF=1 npx vitest run test/runner-docker.test.ts
```

## Where the code is

| File | What it does |
| --- | --- |
| `src/runner/box.ts` | Holds a box and runs what the link asks, as another user |
| `src/runner/boxes.ts` | The link's side: `open`, `run`, `put`, `get`, `out`, `close` |
| `src/runner/serve.ts` | The link's side with the server |
| `src/runner/way-out.ts` | Where the code of an environment with a network may go, and the line to it |
| `src/runner/names.ts`, `kept.ts` | The names it looks up for that, and the addresses it refuses besides the private ones |
| `src/runner/protocol.ts`, `wire.ts` | What the link says to a box and to the server, and the limits |
| `src/runner/probe.ts`, `closed.ts` | What a box reaches, and whether that is acceptable |

Node runs these files as they are, with no packages and no build. From the rest of the repository they import only which addresses are of the internet (`src/shared/public-address.ts` and `net.ts`), and the images take those two.

On the server:

| File | What it does |
| --- | --- |
| `src/server/runner-door.ts` | Answers the link, at `/runner/` |
| `src/core/runners/` | What each runner is doing, in memory |
| `src/core/postgres/computers.ts`, `open-computer.ts` | Who may do what, and a computer open for an agent |
| `src/shared/agent-computer-tools.ts` | The tool the model calls, and where the files go |
| `src/core/postgres/computer-use.ts` | The computer of one answer: when it opens, what the model is told, when it closes |

`test/runner-line.test.ts` has the real link and the server's door talk to each other. `test/postgres-computers.test.ts` adds the database, and `test/postgres-computer-use.test.ts` an agent that answers.
