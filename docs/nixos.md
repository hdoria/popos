# NixOS (x86_64 Linux)

This fork's flake provides the [desktop client](desktop-client.md) as its default package and a separate [PostgreSQL server](server.md). Build from the root of this checkout with flakes enabled. PostgreSQL runs separately.

## Desktop client

```bash
nix build
./result/bin/tucano
```

`nix run` also starts the client. Paste a fresh pairing link from your server into the connection page. Use HTTPS or a loopback address. The client needs a graphical session and an unlocked system keyring to save access.

The wrapper uses nixpkgs' Electron 44. It opens the unpacked app, which keeps its client state in `$XDG_CONFIG_HOME/Tucano Dev` (normally `~/.config/Tucano Dev`). Leave `TUCANO_UPDATE_URL` unset and update the package through Nix. Keep the server's environment and data directory separate from the client.

## PostgreSQL server

```bash
nix build .#tucano-server --out-link result-server
```

The `tucano-server` wrapper runs Node 24. Its package includes the web client, document reader, product configuration and SQL migrations. The server runs without a graphical session.

For a foreground installation, prepare a [database and roles](server.md#what-you-need). In a private server shell, export `TUCANO_DATABASE_URL`, `TUCANO_INSTALLATION_ID` and, if using a separate migration role, `TUCANO_DATABASE_MIGRATION_URL`. Use the same settings and account for all three commands. The [default directories](server.md#settings) are `~/.tucano-server` and `~/.tucano-server-revocations`.

```bash
./result-server/bin/tucano-server owner "Example Owner"   # once on an empty installation
./result-server/bin/tucano-server                         # keep running
./result-server/bin/tucano-server pair                    # in a second server shell
```

You can also run the server with `nix run .#tucano-server` and pass subcommands after `--`. Each database supports [one running server](server.md#one-server-per-installation). For a managed installation, use the service below instead of the foreground commands.

## NixOS service

Add `inputs.popos.url = "github:hdoria/popos";` to the deployment flake and pass `inputs` to the module via `specialArgs`. Pin the revision you intend to deploy in your lock file. Create `/etc/popos/server.env` outside the Nix store, owned by root with mode `0600`. Replace the example URLs and ID for your installation. Keep the credentials out of the Nix configuration and version control.

```dotenv
TUCANO_DATABASE_URL=postgres://tucano_app:REPLACE_ME@db.example.internal:5432/tucano
TUCANO_DATABASE_MIGRATION_URL=postgres://tucano_admin:REPLACE_ME@db.example.internal:5432/tucano
TUCANO_INSTALLATION_ID=example-1
TUCANO_DATA=/var/lib/tucano
TUCANO_REVOCATIONS=/var/lib/tucano-revocations
```

This module runs the server on the default `127.0.0.1:7337`. The [reverse proxy instructions](server.md#reaching-it) cover HTTPS, `TUCANO_URL` and `TUCANO_TRUST_PROXY`.

```nix
{ inputs, ... }:
let
  server = inputs.popos.packages.x86_64-linux.tucano-server;
in
{
  users.groups.tucano = {};
  users.users.tucano = { isSystemUser = true; group = "tucano"; };
  environment.systemPackages = [ server ];
  systemd.services.tucano = {
    wantedBy = [ "multi-user.target" ];
    wants = [ "network-online.target" ];
    after = [ "network-online.target" ];
    serviceConfig = {
      User = "tucano";
      Group = "tucano";
      StateDirectory = [ "tucano" "tucano-revocations" ];
      StateDirectoryMode = "0700";
      UMask = "0077";
      EnvironmentFile = "/etc/popos/server.env";
      ExecStart = "${server}/bin/tucano-server";
      Restart = "on-failure";
      RestartSec = "5s";
      TimeoutStopSec = "30s";
    };
  };
}
```

After activating the configuration, check `systemctl status tucano` and `journalctl -u tucano`. Run the management commands as the service user with the same environment file. The transient command writes the pairing link to your terminal.

```bash
popos_server_command() {
  sudo systemd-run --wait --pipe --collect --uid=tucano --gid=tucano \
    --property=EnvironmentFile=/etc/popos/server.env \
    /run/current-system/sw/bin/tucano-server "$@"
}
popos_server_command owner "Example Owner"   # once on an empty installation
popos_server_command pair
```

Follow the [owner key instructions](server.md#activating-the-owner) for `/var/lib/tucano/owner.key`. Keep both state directories across upgrades. Back up the revocation registry separately from the server keys and database.

## Development

```bash
nix develop
npm ci --ignore-scripts
npm run typecheck
npm run build
npm run dev
```

The shell sets `ELECTRON_EXEC_PATH` for electron-vite and `ELECTRON_OVERRIDE_DIST_PATH` for the npm shim. `npm run dev` opens the desktop client. For a server built from source, use `npm run server` with the [server settings](server.md#from-the-source) in a separate shell.

The shell also provides Go, Python 3, `gio`, curl, git and `xvfb-run`. The optional [WhatsApp helper](postgres-whatsapp.md) runs on the server and needs separate provisioning. Neither package installs it.
