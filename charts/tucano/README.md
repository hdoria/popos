# tucano

Tucano's PostgreSQL server ([docs/server.md](../../docs/server.md)) on Kubernetes: one pod
per installation, its PostgreSQL database outside the chart, and two volumes.

The chart runs the image built from this repository's `Dockerfile`. The upstream image runs
SQLite and cannot start this server, so `image.repository` has no default.

## Before you install

1. **A PostgreSQL database for the installation**, reachable from the cluster, with its roles:
   one that only reads and writes rows (the running server) and, ideally, one that may change
   the schema (migrations at start). [docs/postgres-proof.md](../../docs/postgres-proof.md)
   shows one way to create them. The chart creates no database and no role.
2. **The image**, built from this repository and pushed to a registry the cluster pulls from.
3. **The Secrets** below.

### Secrets

The chart makes no Secret and reads no password from its values. Create the database Secret in
the release's namespace, from files so the URLs stay out of your shell history:

```bash
# Files with one line each, readable only by you, outside any repository.
kubectl -n tucano create secret generic tucano-database \
  --from-file=url=./app-url.txt \
  --from-file=migration-url=./migration-url.txt
```

`url` is the application role's URL (`postgres://<app role>:<password>@<host>:5432/<database>`),
`migration-url` the schema role's. Without a migration URL, leave `database.migrationUrlKey`
empty and the server migrates with `url`.

For agent replies, a second Secret with the OpenAI key:

```bash
kubectl -n tucano create secret generic tucano-openai --from-file=api-key=./openai-key.txt
```

Point the values at them:

```yaml
image:
  repository: registry.example.com/tucano
installation:
  id: acme-1
database:
  existingSecret: tucano-database
  urlKey: url
  migrationUrlKey: migration-url
openai:
  existingSecret: tucano-openai
  apiKeyKey: api-key
```

A rotated Secret reaches the server at its next start: run
`kubectl -n tucano rollout restart statefulset/<release>-tucano`. Pointing the values at another
Secret or key restarts the pod by itself.

## Install

```bash
helm upgrade --install tucano charts/tucano -n tucano -f values.local.yaml
kubectl -n tucano logs -f tucano-tucano-0
kubectl -n tucano exec tucano-tucano-0 -- node out/main/server.js owner "Example Owner"
kubectl -n tucano exec tucano-tucano-0 -- node out/main/server.js pair
helm test tucano -n tucano
```

`owner` runs once per installation and writes `/state/owner.key`. Keep that key in a password
manager, then delete the file (`kubectl exec … -- rm /state/owner.key`). `values.local.yaml` is
ignored by the package; keep it out of version control if it names your hosts.

## Configuration

| Value | Environment | |
|---|---|---|
| `installation.id` | `TUCANO_INSTALLATION_ID` | Required. 1 to 64 letters, digits or hyphens. Never change it: the database refuses another one |
| `installation.name` | `TUCANO_INSTALLATION_NAME` | Optional. Keep it as it was at the first start, set or not: the revocation registry is named after it |
| `database.existingSecret` + `urlKey` | `TUCANO_DATABASE_URL` | Required |
| `database.migrationUrlKey` | `TUCANO_DATABASE_MIGRATION_URL` | Optional, a key in the same Secret |
| `openai.existingSecret` + `apiKeyKey` | `TUCANO_OPENAI_API_KEY` | Optional |
| `openai.model` | `TUCANO_OPENAI_MODEL` | Optional |
| `config.TUCANO_URL` | `TUCANO_URL` | The address people open, printed by `pair` and invites |
| `config.TUCANO_TRUST_PROXY` | `TUCANO_TRUST_PROXY` | `"1"` behind the gateway or another proxy that sets `X-Forwarded-For` |
| `config.TUCANO_PROXY_ELSEWHERE` | `TUCANO_PROXY_ELSEWHERE` | `"1"` when that proxy is outside this pod, as the gateway is. A program in the pod that connects to the server's own address then can't pass for another visitor. Through the Service it may arrive as the node, which this doesn't recognize. Empty with a sidecar proxy |
| `config.TUCANO_LOCALE` | `TUCANO_LOCALE` | `pt` (default) or `en` |
| `config.TUCANO_CONNECTOR_INTERNAL_ORIGINS` | `TUCANO_CONNECTOR_INTERNAL_ORIGINS` | Servers inside your network that [connectors](../../docs/postgres-connectors.md#the-servers-network) may reach, separated by commas |
| `config.TUCANO_AI_PROCESSES` | `TUCANO_AI_PROCESSES` | Calls to [subscriptions](../../docs/server.md#subscriptions) at once, 2 when empty. The nodes need Linux 6.2 or newer |
| `config.TUCANO_AI_PROCESS_MEMORY` | `TUCANO_AI_PROCESS_MEMORY` | The memory each may use, in MB, 384 when empty |
| `config.TZ` | `TZ` | |

The chart sets the rest itself: `TUCANO_HOST=0.0.0.0`, `TUCANO_PORT=7337`,
`TUCANO_DATA=/state` and `TUCANO_REVOCATIONS=/revocations`, as the image does. The schema refuses
any other key under `config`: a password there would land in a ConfigMap, and `TUCANO_TOKEN`
stops this server. It also refuses `auth` and `otel`, which the SQLite chart had: this server has
no token and exports no traces.

`BRAND_DIR` is not in the chart yet.

## Why one replica

One server claims the installation's revocation registry, and sessions and event streams live in
its memory. `replicaCount` above 1 fails the render; `0` stops the pod and keeps the volumes. The
StatefulSet stops the old pod before it starts the new one, so two servers never share the
database and the registry.

## Volumes

Two PersistentVolumeClaims per installation, never one:

- `state-<release>-tucano-0` at `/state`, the data directory: `server.key`, pairing codes, and
  `owner.key` until you delete it. The database accepts only the `server.key` it was set up with.
- `revocations-<release>-tucano-0` at `/revocations`, the revocation registry. The server refuses a
  registry inside the data directory, and refuses to start without the one the database names.

Back up the database and each volume apart from the others. `helm uninstall` leaves both claims
in place; delete them only when the installation is gone.

## Probes

`/readyz` answers only from the pod's own loopback, so the probes are not HTTP probes:

| Probe | Check | Why |
|---|---|---|
| startup | TCP on 7337 | The server migrates, records the installation and claims the registry before it listens. 120 × 5 s by default |
| liveness | TCP on 7337 | Tests the port only. A stalled event loop may still accept TCP connections |
| readiness | `HEAD /readyz` from inside the container, `204` | The image's `HEALTHCHECK`: a query on the application pool. A database outage takes the pod out of the Service |

When the database cannot be reached at start, the server exits with code 1 and Kubernetes
restarts it with back-off; `kubectl logs` names the setting or the reason.

## Ingress

Gateway API (`gateway.enabled`), which needs `gateway.parentRefs`. Set `config.TUCANO_URL`,
`config.TUCANO_TRUST_PROXY: "1"` and, unless a sidecar proxy runs in the pod,
`config.TUCANO_PROXY_ELSEWHERE: "1"`. Turn off response buffering for `/events` on the gateway if it
buffers, and keep query strings out of its access log: pairing and invite links carry codes.

## Upgrading

Change `image.tag` (or the chart, whose `appVersion` is the default tag) and run
`helm upgrade` with the same values. The new pod applies the migrations the database does not have
yet before it listens; the startup probe waits for it. Keep `installation.id`,
`installation.name` and both volumes as they were. Going back to an older image fails on a
database that has newer migrations.

Chart 0.1.x deployed the SQLite server with one `data` volume and a generated token. It cannot be
upgraded in place to 0.2: the volumes differ (Kubernetes refuses to change a StatefulSet's claims),
and there is no import from SQLite. Install 0.2 as a new release on a new database.

## Tests

`helm test` runs two pods:

- `test-connection`: anonymous requests through the Service, with no token and no Secret.
  `GET /` answers `401`, `GET /brand.json` answers `200`, and `HEAD /readyz` answers `404`
  from outside the pod.
- `test-objects`: StatefulSet ready, both Services with endpoints, the ConfigMap's installation
  id and registry path and no `TUCANO_TOKEN`, the ServiceAccount, both PVCs `Bound`, and the
  HTTPRoute accepted when `gateway.enabled`. Its Role can `get` only the release's own objects,
  by name, and no Secret.

Helm 4 deletes the test pods but leaves the test ServiceAccount, Role and RoleBinding behind (and
recreates them on every run, without conflict). To clean up: `kubectl -n <ns> delete
sa,role,rolebinding tucano-tucano-test`. A failing test leaves its pod behind: read it with
`kubectl -n <ns> logs <pod>` and delete it before running again.

`test/render.sh` renders the chart with fictional values and checks what it must render and what
it must refuse. CI runs it (`.github/workflows/chart.yml`).
