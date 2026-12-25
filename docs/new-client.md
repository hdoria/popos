# A company's installation in one command

`new-client` makes a complete [installation](adr/0001-postgresql-por-instalacao.md) for one company on a Docker host: its own PostgreSQL, its server and its HTTPS address. Several installations can share the host. Run the same command again to finish an interrupted run, change the brand or the domain, or check that everything still answers. It keeps the id, the keys and the data, and it never deletes data.

This is part of the [pilot](plans/enterprise-pilot.md). [Set up backups](backup.md) before anyone uses it. Until a restore was tried on a real server, use fictional data.

## What you need

- A Linux host with Docker Engine 28 and Docker Compose 2.31, or newer. The Docker command itself has to be 28 or newer too. The [Docker tests](#test-it) passed with Compose 2.31.0, 5.1.3 and 5.8.1. Older ones leave a running server on its old network. macOS works for trying it out.
- Node.js 24 or newer, and a clone of this repository. `npm ci` is not needed.
- A domain that points at the host, with ports 80 and 443 open to the internet. [Let's Encrypt](https://letsencrypt.org/docs/challenge-types/) uses them to issue the certificate.
- The company's [brand folder](branding.md#a-companys-brand), readable by everyone (`chmod -R a+rX`). All of it is public.

Run the command as a user who can use Docker. That user can read every installation's secrets.

## Install

Check first. A dry run validates the slug, the domain, the brand and the host, says what it would make, and writes and starts nothing.

```bash
npm run new-client -- acme --domain chat.acme.com --brand /srv/brands/acme --dry-run
npm run new-client -- acme --domain chat.acme.com --brand /srv/brands/acme --owner "Example Owner"
```

The first run builds the image from the checkout, which takes a few minutes. The command waits for the database, the server and the HTTPS address. It ends with an error if one of them doesn't answer. If only HTTPS is missing, the installation is already running: fix the DNS or the ports and run the command again. The exit code is `0` once this installation answers, even when [another one's site is down](#when-the-proxy-stops): a script that watches every company has to read the last lines too.

One run at a time can work on a host's installations. Another one started meanwhile stops and says so, before changing anything.

The slug names the containers, the volumes and the folder. It can't change later.

| Option | |
|---|---|
| `--domain`, `--brand` | Required the first time. Use absolute paths for the brand. |
| `--owner "Name"` | Activates the first owner if the installation has nobody. With someone already there, it changes nothing. If an earlier activation was cut short, its unused key is renamed first. |
| `--dry-run` | Checks and reports only. |
| `--root <folder>` | Where the installations keep their files. The default is `~/.config/popos/installations`. It can't be inside a Git checkout. |
| `--image <ref>` | Runs that image instead of building one. See [published images](#published-images). |
| `--build` | Builds the image from this checkout and moves the installation to it. |
| `--tls internal` | Uses certificates from the proxy's own authority, for tests and private networks. Browsers don't trust them. `--tls public` goes back to Let's Encrypt. |

## Hand it to the owner

With `--owner`, the server writes the owner's key to a file in the installation and the command says how to read it. Save the key in a password manager, then delete the file.

```bash
docker exec popos-acme-server-1 cat /state/owner.key
docker exec popos-acme-server-1 rm /state/owner.key
```

Without `--owner`, activate them later with the server's own command:

```bash
docker exec popos-acme-server-1 node out/main/server.js owner "Example Owner"
```

Then make a one-time link and send it to the owner privately. It signs one browser in as the owner and works for 10 minutes. `new-client` never makes this link by itself, because it would end up in logs.

```bash
docker exec popos-acme-server-1 node out/main/server.js pair
```

[server.md](server.md#activating-the-owner) explains both commands.

## What it makes

| | |
|---|---|
| `<root>/acme/installation.env` | The installation id and the two database URLs, with their passwords. Written once. |
| `<root>/acme/postgres-password` | The PostgreSQL superuser's password. Written once. The server never receives it. |
| `<root>/acme/settings.env` | The domain, brand, image and limits. No secrets. |
| `<root>/acme/update.json`, `<root>/acme/update-failed.log` | Only from [`update`](#move-to-another-version): how far a move to another version got, while it is under way, and what the last version that didn't work said. |
| `<root>/_proxy/` | The proxy's settings and one site file per installation. No secrets. |
| Volumes `popos-acme-database`, `popos-acme-state`, `popos-acme-revocations` | The data, `server.key` and the [revocation registry](server.md#the-revocation-registry). `docker compose down -v` leaves them alone. |
| Network `popos-acme_proxy` | Only this server and the proxy. |
| Containers `popos-acme-database-1`, `popos-acme-server-1` | PostgreSQL 18.7 and the server, from [`deploy/compose.yaml`](../deploy/compose.yaml). |
| Container `popos-proxy-caddy-1` | The HTTPS proxy shared by the host, from [`deploy/proxy.yaml`](../deploy/proxy.yaml). |

The installation's folder has mode `0700` and its files `0600`. [Backups](backup.md) hold both secret files, encrypted. If a file is missing and the volumes exist, the command refuses to continue: new secrets would not open the old data. It also refuses when a volume of a finished installation is missing.

### Who reaches the database

The database publishes no port. Its network has only that installation's two containers, and [Docker's isolated mode](https://docs.docker.com/engine/network/drivers/bridge/) keeps the host out of it too. To look inside, use `docker exec -it popos-acme-database-1 psql -U postgres popos`.

`popos_migrator` owns the database and applies the migrations. `popos_app` reads and writes rows and can't change the schema, the installation's identity or the record of migrations. Neither is a superuser. The server migrates when it starts, so its process receives both.

The server reads its database URLs only from environment variables. They come from `installation.env`, so anyone who can run `docker inspect` on this host can see them. That already requires control of Docker.

### HTTPS

One [Caddy](https://caddyserver.com/docs/automatic-https) container answers on ports 80 and 443 for every installation, gets and renews the certificates, and passes each domain to its server. A host has only one port 443, so a proxy per installation would not work. Installations need no host ports of their own.

Each server shares a network with the proxy and with no other installation. So one company's server can't reach another's, by name or by address, except through its public site like anyone else. It still reaches the internet, for the model providers and the connectors.

The server takes the visitor's address, which the limit on wrong guesses reads, from whoever connects to it. What connects from inside its own container, such as a [subscription's](server.md#subscriptions) program, counts as one visitor, whatever address it claims. Past that, it doesn't check that it is the proxy. The network is what guarantees it: besides the host itself, only the proxy and that installation's own database can connect. Don't connect other containers to `popos-acme_proxy`. The proxy ignores an address a visitor sends and writes the one it sees.

### When the proxy stops

| What happens | What the sites do |
|---|---|
| `new-client` for another installation | They keep answering, and open connections stay. The running proxy is only connected to one more network. |
| The proxy or the host restarts | They come back by themselves. The proxy keeps its networks. |
| The proxy's version, ports or limits change | The next `new-client`, for any installation, makes the proxy again. It is connected to every installation's network before it starts. All sites are down meanwhile, since only one container can hold port 443. |
| Docker restarts | All sites are down until it and the containers are back, by themselves. |
| The proxy was removed | They are down until the next `new-client`, for any installation, which brings all of them back. |
| `new-client` is killed while it makes the proxy again | They can be down until the next `new-client`, for any installation. |

Always start the proxy with `new-client` or `docker start`. Running Compose on `deploy/proxy.yaml` by hand can make a proxy that is on no installation's network.

If an installation's network is gone, or has its name and was made for something else, the proxy stays off it. That site answers 502 and the others work. Every run of `new-client` that gets as far as the proxy ends by naming such installations and what to do, even if it fails after that. A dry run names the ones that the run would leave down, as long as the proxy stays the one that is there.

### Going back to an older version of `new-client`

The version from before each installation had its own network puts the installation it runs for back on `popos-proxy`. It doesn't know the other networks. If it makes the proxy again, the installations that had already moved answer 502 until you run the current `new-client` for any one of them.

A version from before `POPOS_TUNNEL` ignores it: the address gets the port back and the proxy asks Let's Encrypt for certificates it can't get. [Stop using the tunnel](#behind-cloudflares-tunnel) first, or run the current `new-client` again.

### Installations from before each had its own network

They shared the network `popos-proxy`, where one server could reach another. Run `npm run new-client -- acme` for each one, in any order. The new network is made and the proxy connected to it while the old server still answers. Then the server is made again on the new network, so that one site is down for as long as a server restart takes. The others keep running, moved or not. The data, the keys and the image stay. If a run is cut short, run it again.

Until all have moved, those left can still reach each other. Each run names them. Afterwards `popos-proxy` stays as the proxy's own network, with nothing else on it. The proxy publishes its ports and asks for certificates through it.

### How many fit on one host

Each installation takes two Docker networks and the proxy takes one. Docker's [default address pools](https://docs.docker.com/engine/network/#automatic-subnet-allocation) have room for about 31, counting its own `bridge`. That makes 14 installations, fewer if other projects on the host have networks. An installation that doesn't fit is refused with an error, and the others keep running.

Memory usually runs out first: 14 installations at the starting limits may use 28 GB. For more, add `default-address-pools` to `/etc/docker/daemon.json` with ranges your network doesn't use, and restart Docker. That takes every site on the host down until Docker and the containers are back. The setting below makes room for 256 networks of up to 253 containers. Networks that exist keep their addresses.

```json
{ "default-address-pools": [{ "base": "10.201.0.0/16", "size": 24 }] }
```

The proxy keeps no access log. Its error log leaves out what comes after `?` in an address, and the `Referer` header with the page the request came from, since pairing and invitation links carry their codes there. An older installation gets this the next time `new-client` runs on its host.

If something else already uses ports 80 and 443, create `<root>/_proxy/settings.env` before the first run. Let's Encrypt still has to reach the domain on port 80 or 443.

```bash
POPOS_HTTP_PORT=127.0.0.1:8080
POPOS_HTTPS_PORT=127.0.0.1:8443
```

### Behind Cloudflare's tunnel

On a host that opens no ports, a [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/) can be the only way in. Docker publishes ports past the rules of `ufw`, so the proxy has to stay on `127.0.0.1`. `cloudflared` has to reach that address: run it as a service of the host, or in a container with `--network host`.

Create `<root>/_proxy/settings.env` before the first run, or change it and run the command again for each installation:

```bash
POPOS_HTTP_PORT=127.0.0.1:8080
POPOS_HTTPS_PORT=127.0.0.1:8443
POPOS_TUNNEL=cloudflare
```

Then add a published application to the tunnel for each installation. Older panels call it a public hostname.

| | |
|---|---|
| Hostname | The installation's domain |
| Service | `https://127.0.0.1:8443` |
| Origin Server Name | The installation's domain |
| Disable TLS certificate verification (No TLS Verify) | On. The certificate is of the proxy's own authority and never leaves the host. |

This is for the whole host. Every address loses the port, plain HTTP is sent to HTTPS, and Let's Encrypt is not used. `--tls` is kept for the day the tunnel goes. The command checks the proxy on this host and doesn't try the public address.

From the first run on, no installation answers outside the tunnel. Until you run the command for each of the others, all visitors of one of them count as the same address, and share the limit on wrong guesses.

The server takes the visitor's address from Cloudflare's `CF-Connecting-IP`. With the ports on another address, anyone could write that header and get around the limit, so the command refuses them. A program on the host, or a server on the proxy's networks, can still write it. In Cloudflare, leave the *Remove visitor IP headers* transform off, or all visitors count as one address, and don't set *Pseudo IPv4* to overwrite headers.

**To stop using the tunnel**, remove `POPOS_TUNNEL`, set the ports, point each domain at the host and run the command for each installation. Before it opens the ports, the first run makes the proxy stop believing that header, for every site.

## Change it later

**Brand.** Edit the folder and run `npm run new-client -- acme`, or point at another one with `--brand`. The server restarts. Sessions stay.

**Domain.** Run it with the new `--domain`. The old address stops answering. Browsers and devices are tied to the address, so each one signs in again with a new link. Keys and data stay.

**Limits, language and time zone.** Edit `settings.env` and run the command again. Write each setting as `NAME=value`, with nothing else on the line. A line that Compose would read another way, such as one starting with `export`, is refused. Each run reads the settings of every installation in the root, to see that no two share a domain, so such a line in one stops the others too. The error names the file and the line. The server and the database start with 1 CPU and 1 GB each (`POPOS_SERVER_CPUS`, `POPOS_SERVER_MEMORY`, `POPOS_DATABASE_CPUS`, `POPOS_DATABASE_MEMORY`). These are starting points and have not been measured under load. `POPOS_LOCALE` names the first channel, so set it to `en` before activating the owner if the company works in English.

**AI providers.** The owner connects them in the app, under [AI providers](postgres-agents.md#ai-providers). To give the server an OpenAI key of its own instead, put `TUCANO_OPENAI_API_KEY=…` in `<root>/acme/server.env`, with mode `0600`, and run the command again. The command never writes that file.

**Email.** To let people [sign in with a code](server.md#signing-in-by-email), put the SMTP server in the same `server.env` and run the command again:

```bash
TUCANO_SMTP_HOST=smtp.example.com
TUCANO_SMTP_FROM=popos@example.com
TUCANO_SMTP_USER=popos
TUCANO_SMTP_PASSWORD='the password'
```

`--dry-run` checks these lines and shows the sender and the server, never the user or the password. A password with `'` or `\` can't be written in this file. `TUCANO_SMTP_PASSWORD_FILE` is refused here, because the server runs in a container and can't read a file of the host. The folder is outside Git, and its [backups](backup.md) are encrypted. A restore doesn't bring these settings back, since whoever chose the mail server would read every code: it names them, and you add them by hand.

**Subscriptions.** The owner can also [sign in to a Claude, ChatGPT or Grok subscription](postgres-agents.md#subscriptions). Two calls at once fit in the 1 GB the server starts with. For more, put `TUCANO_AI_PROCESSES=…` in `server.env`, raise `POPOS_SERVER_MEMORY` in `settings.env` by 400 MB for each and run the command again. The host needs [kernel 6.2 or newer](server.md#subscriptions).

**Connectors.** The owner [connects outside services](postgres-connectors.md) in the app. To let agents reach a server inside the company's network, put `TUCANO_CONNECTOR_INTERNAL_ORIGINS=https://mcp.example.internal` in the same `server.env` and run the command again.

**Calls.** [`calls-host`](calls-host.md) makes the media and a `popos.env` with three lines. Add them to the same `server.env` and run the command again. A [restore](backup.md) doesn't bring them back: add them by hand, once the original installation is off.

**Version.** An installation stays on its image when you run the command again, even after a `git pull`. [`update`](#move-to-another-version) moves it, and comes back by itself when the new version doesn't work. `new-client` with `--build` or `--image` also moves it, with no way back but a [restore](backup.md#restore).

To stop one installation, run `docker stop popos-acme-server-1 popos-acme-database-1`. Start it again with `docker start` and the same names, or with `new-client`. The others keep running.

## Move to another version

```bash
git pull
npm run update -- acme --dry-run
npm run update -- acme
```

`update` builds the image from this checkout, or takes the one given with `--image`, while the site is open. Then, for each installation:

1. It checks what a dry run checks: the installation answers now, on [a network of its own](#installations-from-before-each-had-its-own-network), the version it runs is still on this host, the checkout brings the same major version of PostgreSQL, and the disk has room for a copy of its database.
2. It downloads the PostgreSQL of this checkout if this host doesn't have it yet, so nothing waits for a registry once the site is closed. Then it makes an encrypted [backup](backup.md), if backups are set up, and looks at the disk again. If they aren't, it says so and goes on.
3. It closes the site. Visitors see a short page that tries again by itself. Agents get up to 60 seconds to end the answers they started (`--wait`). An answer cut short says so in its conversation.
4. It stops the server, copies the database beside itself and starts the new version, which applies its migrations.
5. The new version has to be healthy, stay up for 10 seconds and answer through the proxy with the company's brand. Only then does the site open and the copy go.

If anything fails before the site opens, the database and the version from before come back, and so does the site. Nobody was let into the new version, so nothing that someone wrote is lost. What the failed server said is in `<root>/acme/update-failed.log`, which can hold the company's data, so read it before you share it. When it can't be kept, the command says so and goes back all the same. A full disk can stop the way back too: the site stays closed, the command says why, and running it again once there is room ends it. Once the command has written down that the new version works, that version stays: if only opening its site fails, the command says so, and running it again opens it.

Give several names, or `--all`, to move them one at a time. The first that doesn't end well leaves the rest as they are. The command exits with `0` only when every one asked for runs the version and its address answers.

If the run is killed, or the host restarts, run the command again. It goes back if the site had not opened yet, and finishes the move if it had. Run it from the same checkout: one that asks for a PostgreSQL this host doesn't have has to download it first, with the site still closed. Until then `new-client` and `backup` refuse that installation, and [`installations`](#see-how-they-all-are) shows it as a problem.

What to know before:

- **How long it is closed.** The time to copy the database and start the server. The copy is a copy of files, so it takes as long as the disk does.
- **A long migration.** The new version has at most three minutes to be ready, its migrations included, and one that needs longer goes back every time. Move that one with `new-client -- acme --image <ref>`, after a [backup](backup.md): when that command gives up waiting, the server goes on with its migrations.
- **Only the database goes back.** The state volume stays as the new version left it: `server.key`, pairing codes and the folders of the AI accounts.
- **The outside keeps going.** For the seconds that the new version is being tried, its connections to the outside are already on. A routine that was due may run, and a WhatsApp message may arrive. If the version then goes back, the database forgets both: the routine can run a second time, and the message is not in the app.
- **Deploy files.** `deploy/compose.yaml` comes from this checkout, for the new version and for the one it goes back to.
- **After the site opens there is no way back** by this command, because people have written on the new version. A [restore](backup.md#restore) of the backup made in step 2 loses what was written since.
- The proxy stays as it is. `new-client` is what updates it.

## See how they all are

```bash
npm run installations
```

```text
INSTALLATION  VERSION           SERVER                    DATABASE         REPLIES               BACKUP     ADDRESS
acme          0.8.1-ed59070a17  healthy                   healthy, 2.5 GB  2 waiting, 1 running  5.0 h ago  https://chat.acme.com
globex        0.8.1-ed59070a17  Exited (0) 2 minutes ago  healthy, 0.3 GB  0 waiting, 0 running  5.1 h ago  https://chat.globex.com
Disk: 41.2 GB free of 80.0 GB (51%)
PROBLEM globex: server: Exited (0) 2 minutes ago
PROBLEM globex: site: https://chat.globex.com: it answered 502
```

It looks at every installation in the root and at the disk with Docker's volumes. Each of these is a problem:

- the server or the database is missing, stopped or not healthy;
- a folder with an installation's name has no `settings.env` that can be read;
- the server runs another image than the one in `settings.env`, or the installation never finished: run `new-client` again;
- a message has waited more than 10 minutes for its agent;
- the site doesn't answer through the proxy with this company's brand and a certificate that checks out. It is asked on the host, so it says nothing about the domain's DNS or a firewall;
- a [backup](backup.md) isn't set up, or `backup -- status` would complain about it (`--max-hours`);
- less than 10% of the disk is free (`--min-free`), or it couldn't be measured;
- a restore or an [update](#move-to-another-version) didn't finish.

It exits with 1 when there is a problem, and when Docker doesn't answer or the root has no installation, so your monitoring can run it. `--json` prints the same for a program. What couldn't be measured shows as `unknown`, which is `null` in `--json`, and a problem says why. When every backup is damaged, its age says `damaged`. One installation gets 30 seconds, and one that doesn't answer doesn't hide the others.

The command runs on the host, as whoever controls Docker, and no installation can ask for it. It changes nothing, reads each database in a read-only session, and shows only states, sizes, counts and ages: no conversation, document or name of a person.

## Remove one

By hand, on purpose. Take a last [backup](backup.md) and keep it off the host if anyone may want the data. The order matters: the proxy leaves the network before the network goes. Use your `--root` in place of `~/.config/popos/installations`.

```bash
rm ~/.config/popos/installations/_proxy/conf/sites/acme.caddy
proxy=$(docker ps --quiet --filter label=com.docker.compose.project=popos-proxy)
docker exec "$proxy" caddy reload --config /etc/caddy/Caddyfile
docker rm --force $(docker ps --all --quiet --filter label=com.docker.compose.project=popos-acme)
docker network disconnect popos-acme_proxy "$proxy"
docker network rm popos-acme_proxy popos-acme_database
```

The containers are found by label, because one keeps a temporary name if `new-client` is killed while Compose replaces it. If the proxy is not running, run `new-client` for another installation first.

The site is off and the data is still there. The next two lines delete the data and the keys for good.

```bash
docker volume rm popos-acme-database popos-acme-state popos-acme-revocations
rm -r ~/.config/popos/installations/acme
```

If the network was removed while the proxy was stopped, Docker refuses to start the proxy and says that a network was not found. Run `new-client` for any other installation, which makes the proxy again. `new-client` does the same for an installation's own stopped containers. The volumes stay.

## Published images

Without `--image`, each host builds its own image. To run the same one everywhere, publish it once with the **Server image** workflow, by hand and from `main`:

```bash
gh workflow run docker.yml --ref main
```

It builds for x64 and ARM64 and publishes `ghcr.io/<owner>/popos-server:<version>-<commit>`. The run's summary gives the reference with its digest. Pass that one, since a tag can be moved in the registry and a digest can't:

```bash
npm run new-client -- acme --image ghcr.io/<owner>/popos-server:<version>-<commit>@sha256:<digest>
```

Clone the repository at the same commit on the host: `new-client` and the deploy files come from the clone, not from the image. There is no `latest`, and the workflow never moves a tag it already published.

After the first publication, look at the package's visibility on GitHub: a package made by a workflow may take the repository's. A public one needs no sign-in, and can't be made private again. For a private one, sign the host in with `docker login ghcr.io` and a classic personal access token that has only `read:packages`.

## What is not here yet

- A [restore](backup.md) tried on a real server with real storage and a real amount of data.
- A history of how each installation was, and alerts of its own: [`installations`](#see-how-they-all-are) shows how they are now.
- A command that [removes an installation](#remove-one).
- Going back to an older version days after the [update](#move-to-another-version), without a restore on another host.

## Test it

The unit tests run with the general suite. The Docker test makes two installations with two brands and checks isolation, interrupted and repeated runs, restarts, a proxy made again, lost networks, removal, the move from a shared network, and the move to another version and back. It uses the proxy's own certificates and removes what it made.

```bash
NEW_CLIENT_PROOF=1 npx vitest run test/new-client-docker.test.ts
```
