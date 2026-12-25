# The media of calls in one command

`calls-host` starts what [calls](server.md#calls) need beside PopOS, for one company: LiveKit, which carries audio and video, and the voice service (`agentes-voice`), which controls it. It can run on PopOS's host or on a machine of its own. Run the same command again to finish an interrupted run, change an address, move to another version, or check that everything answers. It keeps the secrets.

Nothing here has data to back up. A call lives in PopOS's database, and only its room is here. If this host is lost, make another one and give PopOS the new settings.

## What you need

- A Linux host, x64 or ARM64, with the same Docker, Docker Compose and Node.js as [an installation](new-client.md#what-you-need), and a clone of this repository.
- A private network between this host and PopOS, such as Tailscale. PopOS's containers have to reach it too.
- A public IPv4 address, with two ports open to the internet: `7881/tcp` and `7882/udp`.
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
| `--dry-run` | Checks and reports only. |
| `--root <folder>` | Where the files stay. The default is `~/.config/popos/calls`. It can't be inside a Git checkout. |

## Who reaches what

| Port | Published on | For |
| --- | --- | --- |
| `7880/tcp` | the private address | LiveKit's signalling and commands. PopOS alone |
| `7890/tcp` | the private address | The voice service. PopOS alone |
| `7881/tcp` | every address | Audio and video where UDP is blocked |
| `7882/udp` | every address | Audio and video |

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

There is no TURN, so there are networks that calls don't get through yet: the ones that only let TLS out through port 443.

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
| `<root>/acme/settings.env` | Addresses, ports, memory limits, the voice service's image and the last one that worked. No secrets |
| `<root>/acme/popos.env` | What PopOS needs. Written again by each run that works, and gone while the last one didn't |
| Containers `popos-calls_acme-livekit-1` and `popos-calls_acme-voice-1` | From [`deploy/calls.yaml`](../deploy/calls.yaml). They run as a user that the host doesn't have, with no capabilities and a read-only disk |
| Network `popos-calls_acme_calls` | Only those two |

The folder has mode `0700` and its files `0600`.

LiveKit runs as this file says, and these settings matter:

- **`room.auto_create: false`.** A credential doesn't reopen a room that was closed.
- **`token_revocation.enabled: true`.** Taking someone out also refuses the credentials they had. The voice service has to send `revoke_token_ts`, or the ones made in the last minute still work. A credential made in the same second as the cut still works too. PopOS keeps the ones it asks for to itself, and stops asking for that person before it takes them out. LiveKit, though, renews the credential of whoever is inside and sends it to their browser. It is of no use through PopOS, which never takes a credential from a browser. That is why nobody else may reach 7880.
- **No Redis.** With one, a LiveKit that died came back with whoever had been in it. [ADR 0015](adr/0015-porta-da-reuniao.md#sem-redis) has what was measured.

LiveKit has limits of memory and processes but none of CPU. One would hold its audio back in the middle of a call when it is reached. On a host shared with PopOS, a large call competes with it.

LiveKit's log has the ids of people and calls and the network addresses of who joined. It keeps up to 30 MB.

## Change it later

- **Another address, port or limit.** Run the command with the new address, or edit `settings.env` and run it with only the slug. If the private address or a private port changed, give PopOS the new `popos.env`.
- **Another version of the voice service.** Run it with `--voice-image`. Calls go on: only the voice service restarts, and for those seconds nobody new comes in. If the new one doesn't work, [go back](#go-back-to-the-voice-service-that-worked).
- **Another LiveKit.** Its version is in `deploy/calls.yaml`, so it changes with the checkout. LiveKit restarts and PopOS ends the calls in progress. Do it when nobody is in one.
- **New secrets.** Remove the containers and `secrets.env`, run the command and give PopOS the new `popos.env`. Calls in progress end.

### Go back to the voice service that worked

`settings.env` keeps the last image that passed the command's test, in `POPOS_CALLS_VOICE_IMAGE_WORKED`. When another one fails, the error ends with the command that brings that one back:

```bash
npm run calls-host -- acme --voice-image sha256:<the one in POPOS_CALLS_VOICE_IMAGE_WORKED>
```

It needs the image to be on the host still. `docker image prune` removes one that has no tag, so give each build a tag of its own, such as its commit, until the next one works.

### Remove it

To remove everything, take the three lines out of the installation's `server.env` and run `new-client` there first. Then, on this host:

```bash
docker rm --force popos-calls_acme-livekit-1 popos-calls_acme-voice-1
docker network rm popos-calls_acme_calls
rm -r ~/.config/popos/calls/acme
```

## Test it

The unit tests run with the general suite. The Docker tests need Chromium (`npx playwright install chromium`). The first makes the media of two companies and checks what is published, old credentials, what the voice service tells LiveKit when it takes someone out, a LiveKit that dies with someone inside, and sound between two browsers. The second installs PopOS too, joins them as above and makes a call in the browser through the HTTPS proxy. It runs only on Linux.

```bash
CALLS_HOST_PROOF=1 npx vitest run test/calls-host-docker.test.ts test/calls-installed-docker.test.ts
```

The voice service's repository is private, so a stand-in with the same HTTP contract takes its place. `CALLS_VOICE_IMAGE=<ref>` runs the real one.
