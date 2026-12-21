# WhatsApp device sessions

The optional Go program links one number over the linked-device protocol. It uses PostgreSQL in the installation and runs on the server host. Desktop packages omit it. Each number needs a separate login, a schema and one persistent PostgreSQL connection. This is an unofficial integration. Use a test number. This revision prepares the helper and configuration reader. The running server will read those settings when the server integration and panel land.

## Provision one link

1. Use the installation's PostgreSQL server. Create a lowercase UUIDv4 with `node -p 'crypto.randomUUID()'`. Keep that ID for this link. It is independent of the phone number.
2. As the database operator, create a login named `wa_` followed by the UUID without hyphens. Use `CREATE ROLE <name> LOGIN` and set a unique password privately with `\password <name>` in psql. Replace the placeholder with the generated role name. Give it no memberships or privileges on the application tables or other links. Check the cluster's default database access and limit this login to the installation database. Keep the application and migration roles separate.
3. Supply `TUCANO_DATABASE_MIGRATION_URL` and `TUCANO_INSTALLATION_ID` to the one-time operator process from the installation's secret store. In the repository root run `npx -y tsx@4.23.16 scripts/whatsapp-session.ts <uuid>`. It checks the installation and role, creates the schema, and grants the link permission to create tables there and read the operator's identity row. Repeating the command fails. Keep the operator's credentials out of the connector.
4. Build for the server platform with `node scripts/whatsapp-link.mjs linux x64` or `node scripts/whatsapp-link.mjs mac arm64`. Install the executable under a trusted absolute path. See [the build and license notes](../native/whatsapp/README.md). The parent passes the link's own URL as `TUCANO_WHATSAPP_DATABASE_URL` to that child only. Keep passwords out of arguments and logs. Use a direct connection or session pooling. The [protocol](../native/whatsapp/PROTOCOL.md) documents the identity check and TLS options.

The server configuration reader takes an absolute executable path in `TUCANO_WHATSAPP_BIN` and a private directory in `TUCANO_WHATSAPP_SESSIONS`. Omit the directory setting to disable it. The directory contains only files named `<uuid>.url`, one PostgreSQL URL per file with a login, password, host and database. Percent-encode special characters. The only query option is `sslmode`, which defaults to `verify-full`. Use paths without symbolic links. On POSIX use mode 0700 on the directory, 0600 on the files and 0755 on the executable. Use the service account or root as owner. Avoid writable parent directories. On Windows restrict access using the service account's ACLs.

## Lifecycle

A new installation needs a fresh pairing. A normal restart keeps the device. When signing out, the helper erases the local device keys and clears LID mappings and privacy tokens. If a remote logout leaves either behind, the next startup clears them before reporting an empty device. If the phone could not be notified, unlink the device on the phone too. To retire a link permanently, stop its process, disable the login and remove its secret file. Have the operator verify the installation and identity before removing that one schema and its login.

The [disposable restore proof](postgres-restore.md) excludes `wa_*` schemas from the dump. Provision fresh links after restoration. The repository has no production recovery procedure for device credentials. Keep them out of application exports, diagnostic logs and support bundles.

## Verification without a phone

Build the helper for the host first. With Node 24 and Docker, run

```sh
(cd native/whatsapp && CGO_ENABLED=0 go vet -mod=readonly ./... && CGO_ENABLED=0 go test -mod=readonly ./...)
NODE_OPTIONS=--no-experimental-sqlite WHATSAPP_LINK_PROOF=1 POSTGRES_PROOF=1 npx vitest run test/postgres-whatsapp-session.test.ts test/postgres-whatsapp-config.test.ts test/whatsapp-link.test.ts test/postgres-restore.test.ts --maxWorkers=2
```

The tests use disposable databases and synthetic devices. They check role isolation, competing processes, loss of the database session, device ambiguity, logout and a restore without device schemas. Only the extra check with `TUCANO_WHATSAPP_SMOKE=1` contacts WhatsApp to request a QR code. It never scans the code or sends a message. Leave it unset in CI.
