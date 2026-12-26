# The media of calls in one command

`calls-host` starts what [calls](server.md#calls) need beside PopOS, for one company: LiveKit, which carries audio and video, and the voice service (`agentes-voice`), which controls it. It can run on PopOS's host or on a machine of its own. Run the same command again to finish an interrupted run, change an address, move to another version, or check that everything answers. It keeps the secrets.

Nothing here has data to back up. A call lives in PopOS's database, and only its room is here. If this host is lost, make another one and give PopOS the new settings.

## What you need

- A Linux host, x64 or ARM64, with the same Docker, Docker Compose and Node.js as [an installation](new-client.md#what-you-need), and a clone of this repository.
- A private network between this host and PopOS, such as Tailscale. PopOS's containers have to reach it too.
- A public IPv4 address, with two ports open to the internet: `7881/tcp` and `7882/udp`. For [networks that only let 443 out](#networks-that-only-let-443-out), `443/tcp` and a name too.
- The voice service's image. Its repository is private and publishes none, so build it on the host, or build it elsewhere for the same processor and bring it with `docker save` and `docker load`:

```bash
docker build --tag agentes-voice:<commit> <checkout of agentes-voice>
```

The voice service must have commit `1f10022`, which came in its pull request 3. One without it takes a person out of a call but leaves the credential they had working, so the command refuses it.

Two settings of the system matter. Without the first, Docker can't start the containers after a reboot if the private network comes up later than Docker. Without the second, LiveKit warns that its receive buffer is too small.

```bash
printf 'net.ipv4.ip_nonlocal_bind = 1\nnet.core.rmem_max = 5000000\n' | sudo tee /etc/sysctl.d/90-popos-calls.conf
sudo sysctl --system
```

## Install

```bash
npm run calls-host -- acme --private-ip 100.64.0.9 --public-ip 203.0.113.7 --voice-image agentes-voice:<commit> --dry-run
npm run calls-host -- acme --private-ip 100.64.0.9 --public-ip 203.0.113.7 --voice-image agentes-voice:<commit>
```

The dry run writes nothing and starts nothing. It checks everything but whether the ports are free, whether an image that isn't here yet can be fetched, and whether the voice service is recent enough. The real one waits for both programs and tries them: it makes a room through the voice service, takes a credential for someone, takes that person out, checks that LiveKit then refuses the credential, and closes the room. It ends with an error if any of that fails.

Then give PopOS its side. The command writes three lines to `~/.config/popos/calls/acme/popos.env`. Add them to the installation's `server.env` and [run `new-client` there again](new-client.md#change-it-later). They include the voice service's token: move the file by a private way, such as `scp` over the private network, never in a message, and delete the copies.

| Option |  |
| --- | --- |
| `--private-ip` | Required the first time. The address of this host that PopOS reaches. The command refuses one that isn't of a private network or that this host doesn't have. |
| `--public-ip` | Required the first time. The address browsers send audio and video to. Behind a cloud's address translation, it is the outside one. |
| `--voice-image` | Required the first time. The image is recorded by its content, so moving the tag changes nothing. One that isn't on the host is fetched only when given with its digest. |
| `--behind-cloud-firewall` | Accepts a private address in `10.0.0.0/8`, `172.16.0.0/12` or `192.168.0.0/16`, which the command otherwise refuses. See [who reaches what](#who-reaches-what). It is remembered for that address alone. |
| `--turn-domain <name>` | Also opens port 443, for [networks that only let 443 out](#networks-that-only-let-443-out). It is remembered. `none` closes it again. |
| `--agents <address>` | Also gives [agents a voice](#agents-with-a-voice). The address is the one people open PopOS by. It is remembered. `none` takes the voice away. |
| `--dry-run` | Checks and reports only. |
| `--root <folder>` | Where the files stay. The default is `~/.config/popos/calls`. It can't be inside a Git checkout. |

## Who reaches what

| Port | Published on | For |
| --- | --- | --- |
| `7880/tcp` | the private address | LiveKit's signalling and commands. PopOS alone |
| `7890/tcp` | the private address | The voice service. PopOS alone |
| `7881/tcp` | every address | Audio and video where UDP is blocked |
| `7882/udp` | every address | Audio and video |
| `443/tcp` | every address, only with `--turn-domain` | Audio and video where only port 443 is let out |

**Never open 7880 or 7890 to the internet.** The browser reaches the signalling only through PopOS, which checks the person at each connection ([ADR 0015](adr/0015-porta-da-reuniao.md)). Whoever reached 7880 with an old credential would go around that. On a cloud machine, use the private network's address and not the one the cloud gives the machine: the cloud translates the public address to that one, so its firewall would be the only thing in the way. A rule as wide as 7880 to 7890 would open both. Docker publishes ports ahead of `ufw`, so a rule there doesn't close them.

That is why the command takes only an address such as Tailscale's (`100.64.0.0/10`) or this host's own (`127.0.0.0/8`). If the two programs have to listen on another private address, close 7880 and 7890 to everybody but PopOS in the cloud's firewall, and then say so with `--behind-cloud-firewall`. The command can't check that, so it warns each time it runs. [On Tailscale](#on-tailscale) there is a rule to write too.

Each company has its own LiveKit, voice service, network and secrets, so a second one on the same host needs four other ports. Write them before its first run, and open the two of the media to the internet:

```bash
mkdir -p ~/.config/popos/calls/beta
cat > ~/.config/popos/calls/beta/settings.env <<'EOF'
POPOS_CALLS_SIGNAL_PORT='7980'
POPOS_CALLS_TCP_PORT='7981'
POPOS_CALLS_UDP_PORT='7982'
POPOS_CALLS_VOICE_PORT='7990'
EOF
```

To change the ports of one that is running, edit the same lines and run the command again.

### Networks that only let 443 out

Some company networks let nothing out but TLS through port 443. For them, LiveKit's own TURN server takes the audio and video in on that port and hands it to the media port of the same machine. Install the calls and prove them without it first. Then:

1. Pick a name for this host alone, such as `turn.example.com`, and create one DNS record: `A`, to the address in `--public-ip`, which can't be one of a private network. No `AAAA`, and no proxy in front of it: on Cloudflare, "DNS only". If the domain has `CAA` records, they have to allow `letsencrypt.org`.
2. Open `443/tcp` to the internet. Nothing else on the host can use that port, so this needs a host without PopOS's own proxy, and only one company on it can have it.
3. Run the command with the name. Turning this on or off restarts LiveKit, which ends the calls in progress.

```bash
npm run calls-host -- acme --turn-domain turn.example.com
```

Before it touches anything, it checks that no other program on the host answers on port 443, and that the name leads to this host, because Let's Encrypt stops answering a host that fails too often. It looks the name up again when the name or the public address changes, or when port 443 isn't up. If the DNS doesn't answer then, it only warns. Then it starts the calls, gives PopOS its `popos.env`, and only after that opens port 443: it waits for the certificate, asks LiveKit for a relay as a browser would, and checks that the host reaches its own public address from inside, which is how a relay gets to the media port.

If port 443 fails there, the calls work for whoever connects by the other ports. But LiveKit goes on offering it, and keeps a browser that once failed by the other ports on it for at least 5 minutes, even if those would work by then. Until it is fixed, close it, which also ends the calls in progress:

```bash
npm run calls-host -- acme --turn-domain none
```

If the host doesn't reach its own public address, give it that address too, and make it last through a reboot in the system's network settings. If the host's own firewall refuses what comes from Docker's networks, let `7881/tcp` and `7882/udp` in from them.

```bash
sudo ip address add 203.0.113.7/32 dev lo
```

What keeps this from being a way around PopOS:

- **Who may use it.** LiveKit gives a credential to whoever it let in, and it opens a relay for 5 minutes. One that is open goes on for as long as the browser keeps it, which is what a long call needs, but it only leads to LiveKit, where whoever was taken out has nothing left.
- **Where it leads.** To the media port of this host's public address and nowhere else: no private address, no other public one, no other port of the host.
- **What listens.** Traefik takes the TLS off and passes that one name to LiveKit. It renews the certificate without ending calls, runs with no rights, and has no dashboard. Port 80 stays closed.
- **What that could reach.** Traefik shares a network with LiveKit alone, so the voice service's 7890 is out of its reach. LiveKit's 7880 isn't, because LiveKit listens on it in every network it is on. Whoever took Traefik over could talk to 7880, and would still need a credential there.
- **How much it takes.** Anybody can connect before showing a credential. A connection that doesn't start TLS ends in 10 seconds. From there on, one address holds up to 300, enough for some 150 people in calls behind one office's address, and one that finishes the TLS and then says nothing stays open as one of those. That doesn't stop an attack from many addresses: each connection takes about 100 KB of the 1 GB Traefik has. When that is over, Traefik starts again, which drops whoever came in through 443 and nobody else.

This was proved between browsers that could use nothing else, on one Linux machine. A real network that blocks everything else wasn't tried yet.

### Agents with a voice

A person can call an agent in their private conversation with it ([ADR 0019](adr/0019-voz-dos-agentes.md)). For that, a second program of the voice service's image enters each call: it hears, speaks and asks PopOS for the rest. Without `--agents` it isn't there and nobody is offered such a call.

**What leaves this host.** What the person says goes to Deepgram, with their name and the agent's. What the agent says goes to ElevenLabs. Both charge by use, on your accounts. The ADR says what each keeps.

1. Use an image of the voice service with commit `cc07b32`, which came in its pull request 6. The command doesn't check this. An older one can go on talking for many seconds after the person asks it to stop. Before `074d702`, it can also leave the person waiting for good when an answer fails. Before `cdccf4a`, it also lets Deepgram use the audio to improve its models, and keeps the whole of an answer that was interrupted.
2. Write the two keys on this host. The command reads them from this file alone and never prints them:

```bash
umask 077
mkdir -p ~/.config/popos/calls/acme
nano ~/.config/popos/calls/acme/agents.env
```

```ini
POPOS_CALLS_DEEPGRAM_KEY=
POPOS_CALLS_ELEVENLABS_KEY=
```

3. Run the command with PopOS's address, which this host has to reach:

```bash
npm run calls-host -- acme --agents https://popos.example.com
```

4. `popos.env` now has a fourth line, `TUCANO_VOICE_BRIDGE_TOKEN`. Give it to PopOS like the others, and run the command again: it says whether PopOS answers.

The calls start first, and PopOS gets its three lines. Only then the command asks both companies whether they take their keys and starts the agents' program, so nothing about it keeps people from calling each other. Port 443 comes after, and neither needs the other: if one fails, the other is still tried, and the command says at the end what failed. Turning it on or off, or changing a key, restarts the voice service and not LiveKit: calls between people go on.

The program gets 2 processors and 2 GB, in `POPOS_CALLS_AGENTS_CPUS` and `POPOS_CALLS_AGENTS_MEMORY` of `settings.env`. It takes some 600 MB with nobody in a call. Each call is heard in the language of the person's PopOS. Where everybody speaks one language whatever their PopOS is in, name it in `POPOS_CALLS_AGENTS_LANGUAGE`, such as `pt-BR`.

To take the voice away, take the fourth line out of PopOS first, and then:

```bash
npm run calls-host -- acme --agents none
```

### On Tailscale

A private network isn't PopOS alone. If the tailnet's rules let every device reach every other, each of them reaches 7880 and 7890. Give the two machines a tag each and let only PopOS's through, in the tailnet's [policy file](https://tailscale.com/kb/1337/policy-syntax):

```json
{
  "tagOwners": {
    "tag:popos": ["autogroup:admin"],
    "tag:popos-calls": ["autogroup:admin"]
  },
  "grants": [
    {
      "src": ["tag:popos"],
      "dst": ["tag:popos-calls"],
      "ip": ["tcp:7880", "tcp:7890"]
    }
  ],
  "tests": [
    {
      "src": "tag:popos",
      "proto": "tcp",
      "accept": ["tag:popos-calls:7880", "tag:popos-calls:7890"]
    }
  ]
}
```

- Merge this into the file that is there. Rules only add access, so this one closes nothing while another, such as one from `*` to `*`, still covers the calls' machine. Narrow or remove that one, and first add rules for whatever else depends on it, including your own SSH.
- Give the tags in Tailscale's admin console or with `tailscale up --advertise-tags`. A tagged machine is no longer its owner's: rules for that person stop covering it, and its key no longer expires by default.
- Then check from a device that isn't PopOS's. `curl --max-time 5 http://<private address>:7880` must time out.

## What it makes

|  |  |
| --- | --- |
| `<root>/acme/secrets.env` | LiveKit's key and secret and the voice service's token. Written once |
| `<root>/acme/settings.env` | Addresses, ports, limits of memory and CPU, the voice service's image and the last one that worked. No secrets |
| `<root>/acme/popos.env` | What PopOS needs. Written again by each run that works, and gone while the last one didn't |
| Containers `popos-calls_acme-livekit-1` and `popos-calls_acme-voice-1` | From [`deploy/calls.yaml`](../deploy/calls.yaml). They run as a user that the host doesn't have, with no capabilities and a read-only disk |
| Network `popos-calls_acme_calls` | Only those two, and the agents' program |
| With `--agents`, container `popos-calls_acme-agents-1` | From [`deploy/calls-agents.yaml`](../deploy/calls-agents.yaml). It publishes no port |
| With `--agents`, `<root>/acme/bridge.env` | What the agents' program shows PopOS. Written once. You write `agents.env`, beside it |
| With `--turn-domain`, container `popos-calls_acme-turn-1`, network `popos-calls_acme_turn`, which it shares with LiveKit alone, and volume `popos-calls_acme_certificates` | From [`deploy/calls-turn.yaml`](../deploy/calls-turn.yaml). The volume keeps the certificate and its key. `popos-calls_acme-turn-files-1` prepares it and ends |

The folder has mode `0700` and its files `0600`.

LiveKit runs as this file says, and these settings matter:

- **`room.auto_create: false`.** A credential doesn't reopen a room that was closed.
- **`token_revocation.enabled: true`.** Taking someone out also refuses the credentials they had. The voice service has to send `revoke_token_ts`, or the ones made in the last minute still work. A credential made in the same second as the cut still works too. PopOS keeps the ones it asks for to itself, and stops asking for that person before it takes them out. LiveKit, though, renews the credential of whoever is inside and sends it to their browser. It is of no use through PopOS, which never takes a credential from a browser. That is why nobody else may reach 7880.
- **No Redis.** With one, a LiveKit that died came back with whoever had been in it. [ADR 0015](adr/0015-porta-da-reuniao.md#sem-redis) has what was measured.

LiveKit has limits of memory and processes but none of CPU. One would hold its audio back in the middle of a call when it is reached. On a host shared with PopOS, a large call competes with it. To keep some of the host for the others, set `POPOS_CALLS_LIVEKIT_CPUS` in `settings.env` to a number of processors well above what the calls use, such as `3` on a host with four, and run the command again. That restarts LiveKit, which ends the calls in progress.

LiveKit's log has the ids of people and calls and the network addresses of who joined. It keeps up to 30 MB.

## Change it later

- **Another address, port or limit.** Run the command with the new address, or edit `settings.env` and run it with only the slug. If the private address or a private port changed, give PopOS the new `popos.env`.
- **Another version of the voice service.** Run it with `--voice-image`. Calls go on: only the voice service restarts, and for those seconds nobody new comes in. If the new one doesn't work, [go back](#go-back-to-the-voice-service-that-worked).
- **Another LiveKit.** Its version and its settings are in `deploy/calls.yaml`, so they change with the checkout. LiveKit restarts and PopOS ends the calls in progress. Do it when nobody is in one. The first run with the version that brought `--turn-domain` does this too, even for whoever doesn't use port 443.
- **New secrets.** Remove the containers and `secrets.env`, run the command and give PopOS the new `popos.env`. Calls in progress end.

### Go back to the voice service that worked

`settings.env` keeps the last image that passed the command's test, in `POPOS_CALLS_VOICE_IMAGE_WORKED`. When another one fails, the error ends with the command that brings that one back:

```bash
npm run calls-host -- acme --voice-image sha256:<the one in POPOS_CALLS_VOICE_IMAGE_WORKED>
```

It needs the image to be on the host still. `docker image prune` removes one that has no tag, so give each build a tag of its own, such as its commit, until the next one works.

### Remove it

To remove everything, take its lines out of the installation's `server.env` and run `new-client` there first. Then, on this host:

```bash
docker rm --force popos-calls_acme-livekit-1 popos-calls_acme-voice-1 popos-calls_acme-agents-1 popos-calls_acme-turn-1 popos-calls_acme-turn-files-1
docker network rm --force popos-calls_acme_calls popos-calls_acme_turn
docker volume rm --force popos-calls_acme_certificates
rm -r ~/.config/popos/calls/acme
```

## Test it

The unit tests run with the general suite. The Docker tests need Chromium (`npx playwright install chromium`). The first makes the media of two companies and checks what is published, old credentials, what the voice service tells LiveKit when it takes someone out, a LiveKit that dies with someone inside, and sound between two browsers. With the real voice service it also starts the agents' program with made-up keys, and takes it away. The second installs PopOS too, joins them as above and makes a call in the browser through the HTTPS proxy. The third opens port 443 with a certificate from a test authority, makes a call that can use nothing else, and asks the relay for what it must refuse. The last two run only on Linux, and the third needs port 443 free.

```bash
CALLS_HOST_PROOF=1 npx vitest run test/calls-host-docker.test.ts test/calls-installed-docker.test.ts test/calls-turn-docker.test.ts
```

The voice service's repository is private, so a stand-in with the same HTTP contract takes its place. `CALLS_VOICE_IMAGE=<ref>` runs the real one.
