# A company's installation in one command

`new-client` makes a complete [installation](adr/0001-postgresql-por-instalacao.md) for one company on a Docker host: its own PostgreSQL, its server and its HTTPS address. Several installations can share the host. Run the same command again to finish an interrupted run, change the brand or the domain, or check that everything still answers. It keeps the id, the keys and the data, and it never deletes anything.

This is part of the [pilot](plans/enterprise-pilot.md). [Set up backups](backup.md) before anyone uses it. Until a restore was tried on a real server, use fictional data.

## What you need

- A Linux host with Docker Engine 28 and Docker Compose 2.24, or newer. macOS works for trying it out.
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

The first run builds the image from the checkout, which takes a few minutes. The command waits for the database, the server and the HTTPS address. It ends with an error if one of them doesn't answer. If only HTTPS is missing, the installation is already running: fix the DNS or the ports and run the command again.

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
| `<root>/_proxy/` | The proxy's settings and one site file per installation. No secrets. |
| Volumes `popos-acme-database`, `popos-acme-state`, `popos-acme-revocations` | The data, `server.key` and the [revocation registry](server.md#the-revocation-registry). `docker compose down -v` leaves them alone. |
| Containers `popos-acme-database-1`, `popos-acme-server-1` | PostgreSQL 18.7 and the server, from [`deploy/compose.yaml`](../deploy/compose.yaml). |
| Container `popos-proxy-caddy-1` | The HTTPS proxy shared by the host, from [`deploy/proxy.yaml`](../deploy/proxy.yaml). |

The installation's folder has mode `0700` and its files `0600`. [Backups](backup.md) hold both secret files, encrypted. If a file is missing and the volumes exist, the command refuses to continue: new secrets would not open the old data. It also refuses when a volume of a finished installation is missing.

### Who reaches the database

The database publishes no port. Its network has only that installation's two containers, and [Docker's isolated mode](https://docs.docker.com/engine/network/drivers/bridge/) keeps the host out of it too. To look inside, use `docker exec -it popos-acme-database-1 psql -U postgres popos`.

`popos_migrator` owns the database and applies the migrations. `popos_app` reads and writes rows and can't change the schema, the installation's identity or the record of migrations. Neither is a superuser. The server migrates when it starts, so its process receives both.

The server reads its database URLs only from environment variables. They come from `installation.env`, so anyone who can run `docker inspect` on this host can see them. That already requires control of Docker.

### HTTPS

One [Caddy](https://caddyserver.com/docs/automatic-https) container answers on ports 80 and 443 for every installation, gets and renews the certificates, and passes each domain to its server. A host has only one port 443, so a proxy per installation would not work. The proxy reaches the servers by name on a Docker network, so installations need no host ports of their own.

The servers share that network, so one server can reach another's HTTP port without going through the proxy. It gets the same sign-in as anyone on the internet, but could give a false visitor address to the limit on wrong guesses.

The proxy keeps no access log. Its error log leaves out what comes after `?` in an address, since pairing and invitation links carry their codes there.

If something else already uses ports 80 and 443, create `<root>/_proxy/settings.env` before the first run. Let's Encrypt still has to reach the domain on port 80 or 443.

```bash
POPOS_HTTP_PORT=127.0.0.1:8080
POPOS_HTTPS_PORT=127.0.0.1:8443
```

## Change it later

**Brand.** Edit the folder and run `npm run new-client -- acme`, or point at another one with `--brand`. The server restarts. Sessions stay.

**Domain.** Run it with the new `--domain`. The old address stops answering. Browsers and devices are tied to the address, so each one signs in again with a new link. Keys and data stay.

**Limits, language and time zone.** Edit `settings.env` and run the command again. Write each setting as `NAME=value`, with nothing else on the line. A line that Compose would read another way, such as one starting with `export`, is refused. Each run reads the settings of every installation in the root, to see that no two share a domain, so such a line in one stops the others too. The error names the file and the line. The server and the database start with 1 CPU and 1 GB each (`POPOS_SERVER_CPUS`, `POPOS_SERVER_MEMORY`, `POPOS_DATABASE_CPUS`, `POPOS_DATABASE_MEMORY`). These are starting points and have not been measured under load. `POPOS_LOCALE` names the first channel, so set it to `en` before activating the owner if the company works in English.

**OpenAI key.** Put `TUCANO_OPENAI_API_KEY=…` in `<root>/acme/server.env`, with mode `0600`, and run the command again. The command never writes that file.

**Version.** An installation stays on its image when you run the command again, even after a `git pull`. Take a [backup](backup.md), then run it with `--build` or `--image`. The new version applies its migrations, and an older version can't open the database after that.

To stop one installation, run `docker stop popos-acme-server-1 popos-acme-database-1`. Start it again with `docker start` and the same names, or with `new-client`. The others keep running.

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
- Calls, corporate sign-in and monitoring.
- A command that removes an installation. Do that by hand, on purpose.

## Test it

The unit tests run with the general suite. The Docker test makes two installations with two brands and checks isolation, interrupted and repeated runs, and restarts. It uses the proxy's own certificates and removes what it made.

```bash
NEW_CLIENT_PROOF=1 npx vitest run test/new-client-docker.test.ts
```
