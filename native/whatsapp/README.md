# tucano-whatsapp

This program links one WhatsApp number by QR code or by a pairing code using
[whatsmeow](https://github.com/tulir/whatsmeow). The server runs one process per number
and talks to it in newline-delimited JSON over stdin and stdout. [PROTOCOL.md](PROTOCOL.md) has
the details, and the TypeScript side is `src/core/whatsapp/link.ts`.

The program maintains the connection, delivers incoming messages and sends what the core
requests. The core controls access, approvals and limits. Only one-to-one chats are supported.

Each link keeps its device keys and contact data in a dedicated schema in the installation's
PostgreSQL database. The operator provisions the login and schema before the first start.
See [PostgreSQL session](PROTOCOL.md#postgresql-session) for the credential, identity and
connection requirements. The server must keep the credential and run the helper on its side.

## Build

The program needs Go. `go.mod` sets the version, and `GOTOOLCHAIN=auto`, Go's default, downloads
that version when the installed one is older. The PostgreSQL driver (`github.com/lib/pq`) and
the rest of the program build with `CGO_ENABLED=0`. From the repository root, run

```sh
node scripts/whatsapp-link.mjs mac arm64   # or mac x64, win x64, linux x64, linux arm64
# → build/whatsapp/<os>-<arch>/tucano-whatsapp[.exe]
```

The script runs `go build -trimpath -ldflags "-s -w"` and skips the build when the sources haven't
changed (`build/whatsapp/<target>/VERSION` holds a hash of them).

With the modules cached, unit tests run offline without a database or a phone.

```sh
cd native/whatsapp
CGO_ENABLED=0 go vet -mod=readonly ./...
CGO_ENABLED=0 go test -mod=readonly ./...
```

## Licenses

- **whatsmeow** (`go.mau.fi/whatsmeow`) is under the **Mozilla Public License 2.0**. It is used
  unmodified, as an ordinary Go module dependency. None of its files are vendored, copied or
  changed here. Its source is at https://github.com/tulir/whatsmeow, and the exact version is
  pinned in `go.mod` and `go.sum`.
- whatsmeow depends on **`go.mau.fi/libsignal`, which is under GPL-3.0**. It is linked into this
  binary, which therefore has to be distributed under terms compatible with GPL-3.0. MPL-2.0 allows
  combination with GPL-3.0 (section 3.3). The program runs as a separate process and speaks to
  Tucano only through JSON on stdin and stdout, which keeps the GPL-3.0 code out of the Apache-2.0
  app. Shipping this binary still has two consequences:
  - Distribute this folder's source, and the source of every dependency, with the binary, or offer
    it.
  - Include the GPL-3.0 and MPL-2.0 license texts, and the notices of the other dependencies.
    These are BSD, MIT, ISC and Apache-2.0: `golang.org/x/*`, `google.golang.org/protobuf`,
    `github.com/lib/pq`, `go.mau.fi/util` (MPL-2.0), `github.com/rs/zerolog`, `filippo.io/edwards25519`
    and others. `go version -m tucano-whatsapp` lists them.

  This folder is therefore licensed under **GPL-3.0** (`LICENSE`), unlike the rest of Tucano,
  which stays Apache-2.0. `scripts/whatsapp-link.mjs` puts `LICENSE` and a `NOTICES.txt` (every
  linked module, its version and its license text) next to each binary it builds. Keep those files
  with the binary when distributing it. The source is in this folder in the same repository.

