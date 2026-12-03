# Release Pipeline — NumzLab dev → NumzLab production

> **UPDATE 2026-12-03 — production now runs on NumzLab.** The OCI host and the RocketVPS stack are retired; the sections
> further down (marked *legacy*) describe the old SSH-to-server flow and are kept for history. What is true now is in the
> next section.

## Release on NumzLab (current)

```
git push origin main
  -> GitHub Actions "Build release images": fuel-api tests, migration manifest, frontend lint/test/build,
     build 3 images tagged with the full commit SHA, push to Docker Hub, verify manifests   (no deploy step)
  -> NumzLab: numzfleet-prod-autodeploy.timer (every 5 min) runs bin/auto-deploy
       newest commit after the running one whose three images exist
       -> bin/deploy rehearse <sha>   migrations on a THROWAWAY copy of the newest production DB dump (no network)
       -> bin/deploy deploy <sha>     baseline pg_dump, migrations, pull, recreate erb-worker/erb-api/fuel-api/frontend,
                                      health gate, automatic rollback to the previous tag on failure
       -> ntfy alert (deployed / refused / failed / needs you)
```

Why pull and not push: NumzLab is behind NAT and its SSH/Postgres/Portainer must never be exposed, so GitHub cannot reach
it. Nothing in CI holds a key to production any more.

Where things live (NumzLab): project `/srv/projects/numzfleet-prod` (compose project `numzfleet-prod`, `bin/compose`,
`bin/deploy`, `bin/auto-deploy`, `local/compose.override.yml`, `.env` files; backed up nightly as config set `fleetprod`).

| I want to ... | Do |
|---------------|----|
| see what the watcher did | `/srv/projects/numzfleet-prod/bin/auto-deploy --status` (log in `state/auto-deploy.log`) |
| pause automatic deploys | `touch /srv/projects/numzfleet-prod/DEPLOY_PAUSED` (delete the file to resume) |
| try a release without deploying | `bin/deploy check <sha>` (read-only) or `bin/deploy rehearse <sha>` (migrations on a throwaway DB) |
| deploy by hand | `bin/deploy deploy <sha>` (full 40-hex SHA; the watcher and this tool share one lock) |
| roll back | `bin/deploy deploy <previous-sha>`; the pre-release database dump is in `/srv/backups/manual/numzfleet-prod-deploys/<timestamp>/` |
| retry a release the watcher refused | remove its SHA from `state/failed` (or push a fix) |

Rules enforced by the tooling: a release is deployed only if all three images exist (so the CI tests passed); a change to
`docker-compose.prod.yml` stops the deploy for manual review; deploys are blocked 02:15-04:05 UTC (nightly + off-site
backups); a failing SHA is remembered and not retried; the two legacy baseline migrations
(`20260503_create_operation_sessions_tables.sql`, `20260427_daily_intelligent_refueling.sql`) are skipped as on first
install, any other failing migration stops the release.

---

# Legacy: NumzLab dev → OCI production

**Single branch, single pipeline.** There is no staging environment and no `develop` branch — see
[legacy/staging-archived/](../legacy/staging-archived/) for the retired v3 staging+promotion model.

## Active flow

```mermaid
flowchart TD
  Dev["NumzLab dev\n./scripts/dev (hot reload)"] --> Push["git push origin main"]
  Push --> QC["GitHub Actions: quality-checks\nfuel-api tests, migration manifest, frontend build"]
  QC -->|pass| Build["build-and-push\nbuild 3 SHA-tagged images, push Docker Hub"]
  QC -->|fail| StopA["Pipeline stops — nothing pushed"]
  Build --> Verify["Verify image manifests exist"]
  Verify --> SSH["SSH to OCI\npromote-to-production.sh"]
  SSH --> Backup["Pre-migration DB backup\n(snapshot of currently-live SHA)"]
  Backup --> Migrate["Run Postgres migrations\n(idempotent, DROP/TRUNCATE blocked)"]
  Migrate --> Pull["docker compose pull"]
  Pull --> Up["docker compose up -d --wait"]
  Up --> IntHealth["Internal health checks\n(containers, 127.0.0.1 endpoints)"]
  IntHealth --> PubHealth["Public health checks\nhttps://numz.site/health, /api/health"]
  PubHealth -->|pass| Done["Deployment complete"]
  IntHealth -->|fail| Rollback
  PubHealth -->|fail| Rollback
  Migrate -->|fail| Rollback
  Pull -->|fail| Rollback
  Up -->|fail| Rollback
  Rollback["AUTO-ROLLBACK\nredeploy previous SHA's images\n(migrations stay forward)"] --> Failed["Workflow fails — production restored to last-known-good"]
```

1. **Develop** on NumzLab: `./scripts/dev` (hot reload). Test locally.
2. **Commit and push to `main`** — that's the only trigger:

```bash
git add .
git commit -m "..."
git push origin main
```

3. **GitHub Actions** (`.github/workflows/main.yml`, the only path to OCI) runs automatically:
   - `quality-checks`: fuel-api tests, migration-manifest validation, frontend build — any failure stops the pipeline before anything is built or pushed.
   - `build-and-push`: builds and pushes 3 SHA-tagged images (frontend, backend, ERB) to Docker Hub.
   - `deploy-oci`: verifies the images actually landed on Docker Hub, SSHs to OCI, and runs `promote-to-production.sh` → `full-production-deploy.sh`, which takes a **pre-migration backup**, runs migrations, pulls + starts the new images, and runs internal + public health checks. Any failure after the backup **automatically redeploys the previous SHA's images** (migrations are additive and stay forward — same policy as `rollback.sh`), then the workflow still fails so you know the release didn't ship.
4. OCI is **pull-only** (`docker compose pull` + `up`) — it never runs `npm install`, `npm run build`, or `docker compose build`.

Manual/break-glass equivalent, without waiting on CI (e.g. to redeploy a SHA that already built):

```bash
python3 deployment/scripts/auto_deploy.py --skip-git --deploy-image-tag <full-git-sha>
```

Or directly on OCI:

```bash
./deployment/run-migrate-and-deploy.sh <full-git-sha> deployment/.env
```

Migrations: see [MIGRATIONS_AND_DEPLOY.md](MIGRATIONS_AND_DEPLOY.md).

---

## Images (Docker Hub)

| Image | Purpose |
|-------|---------|
| `{namespace}/numzfleet-frontend:{SHA}` | Static frontend (nginx) |
| `{namespace}/numzfleet-backend:{SHA}` | fuel-api (Node) |
| `{namespace}/numzfleet-erb:{SHA}` | ERB API + worker (same image, different command) |

Default namespace in this repo’s examples: **`numz14`** (set `DOCKERHUB_USERNAME` / `REGISTRY_PREFIX` accordingly).

## Compose file

- [compose/docker-compose.prod.yml](compose/docker-compose.prod.yml) — all required services (`frontend`, `backend`, `erb-api`, `erb-worker`, `db`, `traccar-mysql`, `traccar`), **`image:` only**, plus **`caddy`** on **host ports 80 and 443** reverse-proxying to `frontend:80` (TLS via Let’s Encrypt; same-origin routing as [ROUTING.md](../ROUTING.md)). Config: [caddy/Caddyfile](caddy/Caddyfile). **Oracle VCN / security lists** must allow **ingress TCP 80 and 443** to the instance (host `ufw` alone is not enough). If **port 80 is already in use**, stop the conflicting service before `compose up`.

### Traccar raw GPS ports (OCI + compose)

GPS trackers open **plain TCP** to the **host public IP** (or DNS) on the ports Traccar listens on. Those ports are published in `deployment/compose/docker-compose.prod.yml` and must match [`backend/conf/traccar.xml`](../backend/conf/traccar.xml) `*.port` entries. **Do not** open VCN ingress for a port that is not both published and configured, or you will see timeouts/refusals with no benefit.

| TCP (host) | `traccar.xml` key | Notes |
|------------|-------------------|--------|
| 5001 | `gps103.port` | |
| 5002 | `tk103.port` | |
| 5003 | `gl200.port` | |
| 5004 | `gl100.port` | |
| 5005 | `t55.port` | |
| 5006 | `teltonika.port` | Teltonika devices |
| 5009 | `meiligao.port` | |
| 5013 | `h02.port` | e.g. Mictrack MT532 / H02 |
| 5020 | `gpsgate.port` | |
| 5055 | `osmand.port` | OsmAnd / HTTP-style reporting |

**Traccar web UI / REST** is **not** meant to be on public **8082** in this stack: compose binds **`127.0.0.1:8082:8082`**. Browsers use **`https://<domain>/traccar/*`** (Caddy → `frontend` nginx → `traccar:8082` on the Docker network). **OCI does not need 8082** unless you intentionally change that binding (not recommended).

**Production tightening:** allow **80, 443** plus **only** the GPS ports you actually deploy (e.g. **5013** for MT532-only fleets). Remove unused ingress rules when you drop compose ports. The repo’s [`oci-server-setup.sh`](oci-server-setup.sh) opens a broad **5001–5020** range for convenience; on OCI prefer explicit rules per port in use.

If you previously opened **5027** in OCI after an old compose line, **remove that ingress rule** after deploy (5027 is not used in `traccar.xml` and is no longer published).

## Public exposure (single domain, no ports)

Only **Caddy** is published to the public interface (`80/443`). The `frontend` (`3002`), `backend` (`3000`), and `traccar` (`8082`) services are **bound to `127.0.0.1`** on the host so they are reachable only via the in-Docker network and via SSH tunnels, never from the public internet. Users access everything at `https://<domain>/`:

| Public URL                       | Reaches                                  |
|----------------------------------|------------------------------------------|
| `https://<domain>/`              | SPA (frontend nginx)                     |
| `https://<domain>/api/*`         | fuel-api (backend) via frontend `/api`   |
| `https://<domain>/api/health`    | fuel-api health (added in this baseline) |
| `https://<domain>/socket.io/*`   | fuel-api Socket.IO                       |
| `https://<domain>/traccar/*`     | Traccar (Java) via frontend `/traccar`   |

Operator/admin direct access (debug only) via SSH tunnel:

```bash
ssh -L 3000:127.0.0.1:3000 -L 3002:127.0.0.1:3002 -L 8082:127.0.0.1:8082 <user>@<host>
```

## Server layout

SSH from Windows (key ACLs, interactive vs one-liner checks): [OCI_SSH.md](OCI_SSH.md).

1. Clone repo (for `deployment/compose`, `deployment/deploy`, `backend/.env`, `backend/conf/traccar.xml`). OCI default: **`~/NUMZFLEET`** — [oci-server-setup.sh](oci-server-setup.sh) (same path in `deployment/scripts/auto_deploy.env.example`).
2. Copy [deployment/.env.example](.env.example) → `deployment/.env` and set `IMAGE_TAG` to the **full git SHA** you are deploying.
3. Configure [../backend/.env](../backend/.env) (secrets, `POSTGRES_PASSWORD` or `DATABASE_URL` with host `db`, `TRACCAR_MYSQL_PASSWORD`, `ERB_API_TOKEN`, production `CORS_ORIGIN` / auth, etc.).

## Deploy commands

From repo root on the server:

```bash
bash deployment/deploy/deploy-from-registry.sh <full-git-sha> deployment/.env
```

This runs `docker compose pull` then `docker compose up -d` against `deployment/compose/docker-compose.prod.yml`.

### Migration + Deploy Flow

Use this when a release includes **Postgres schema changes** under `fuel-api/migrations/`. It applies migrations **before** pulling images and restarting the stack, so the database matches the new backend.

**See [MIGRATIONS_AND_DEPLOY.md](MIGRATIONS_AND_DEPLOY.md)** for the full truth table (which scripts run migrations vs images-only).

```bash
chmod +x deployment/run-migrate-and-deploy.sh
./deployment/run-migrate-and-deploy.sh <full-git-sha>
```

Optional second argument: path to the deployment env file (defaults to `deployment/.env`):

```bash
./deployment/run-migrate-and-deploy.sh <full-git-sha> deployment/.env
```

**What it does**

1. Loads `deployment/.env` then `backend/.env` (requires **`DATABASE_URL`** in `backend/.env` with host `db` for in-stack Postgres).
2. Prints a **masked** `DATABASE_URL` and verifies connectivity with **`psql` inside the `numzfleet-prod-db` container** when that container is running (falls back to host `psql` if the container is not up and `psql` is on `PATH`).
3. Scans each migration file for forbidden **`DROP`** / **`TRUNCATE`** tokens (comment-aware when `perl` is available); aborts if found.
4. Applies migrations **in order** with `psql -v ON_ERROR_STOP=1`:
   - `20260503_create_operation_sessions_tables.sql`
   - `20260427_daily_intelligent_refueling.sql` (session totals + refuel intelligence columns, including **`plannedFuelLitres`** — idempotent `IF NOT EXISTS`)
   - `20260429_refuel_status_incomplete.sql`
5. Calls the existing **`deployment/deploy/deploy-from-registry.sh`** (unchanged registry-only deploy) — **migrations always run before image pull / container recreate** for this wrapper.
6. Verifies **two** public health endpoints, each with retries, and **fails fast** if either is unhealthy:
   - **Edge:** `GET /health` (frontend nginx static `200 ok`) — proves Caddy → frontend reachability. Override with `HEALTHCHECK_URL`.
   - **Backend (through edge):** `GET /api/health` (fuel-api) — proves Node API and `/api` proxy. Override with `API_HEALTHCHECK_URL`. Use `SKIP_API_HEALTH=1` only when intentionally rolling back to an image that pre-dates this endpoint.
   Both URLs default to the first `CORS_ORIGIN` value (default `https://numz.site`).
7. Writes a timestamped log under **`deployment/logs/`**.

**Safety:** migrations are **idempotent** and **additive** (no `DROP` / `TRUNCATE`); the wrapper enforces that before running SQL. You can still run **`deploy-from-registry.sh` alone** when no migration file changed.

### `auto_deploy.py` (workstation → server)

Single entrypoint from your laptop: **optional commit**, **`git push origin HEAD:<branch>`** (so the commit you are on updates remote `main` even when checked out on another branch), **SSH** to the server, **`git fetch` + reset** (or merge — see `NUMZFLEET_GIT_PULL_STRATEGY`), then **`deploy-from-registry.sh`** or **`run-migrate-and-deploy.sh`** when `fuel-api/migrations/` changed.

| Step | What runs |
|------|-----------|
| Config | optional `scripts/auto_deploy.env` (gitignored; copy [auto_deploy.env.example](scripts/auto_deploy.env.example)) |
| Git | `git add .` → commit (message from `-m`, or auto from staged paths, or prompt) → `git push origin HEAD:<branch>` → `git fetch` + optional upstream tweak (VS Code sync) |
| Registry tag | Uses **full `HEAD` SHA** for `IMAGE_TAG` by default. If this push **did not** match CI image `paths:` (deployment-only), **defaults to the latest ancestor commit** that touched `frontend/`, `fuel-api/`, `erb-fuel-monitor/`, or the image workflow — so `docker pull` does not hit **manifest unknown**. Override with **`NUMZFLEET_DEPLOY_IMAGE_TAG`** or **`--deploy-image-tag`**, or disable auto pick with **`--no-auto-image-sha`** / **`NUMZFLEET_AUTO_DEPLOY_IMAGE_FROM_LAST_CI_COMMIT=0`**. After **workflow_dispatch** for the same SHA, use **`--no-auto-image-sha`** or explicit **`--deploy-image-tag HEAD`** so images match `HEAD`. |
| SSH / keys | Same expectations as [ssh-prod.sh](../ssh-prod.sh); details [OCI_SSH.md](OCI_SSH.md). Windows: **`deployment/scripts/...`** with forward slashes, or **`deployment\\scripts\\auto_deploy.cmd`**. **One SSH session** runs server git sync then migrate/deploy (and optional Traccar restart). During the CI wait, **OpenSSH ControlMaster** can keep a background SSH session open (default on when waiting for images) — see **`NUMZFLEET_SSH_MULTIPLEX_DURING_CI_WAIT`**. Long remote steps use **`NUMZFLEET_SSH_SERVER_ALIVE_INTERVAL`** (default 30s) to reduce idle drops. |

**Common commands** (repo root):

```bash
python deployment/scripts/auto_deploy.py --help
python deployment/scripts/auto_deploy.py -m "release: your summary"
python deployment/scripts/auto_deploy.py --skip-git --skip-wait
python deployment/scripts/auto_deploy.py --dry-run --skip-git
```

**Useful flags**: `--skip-git` (deploy only), `--skip-deploy` (push only), `--skip-wait` (skip CI buffer sleep), `--no-migrations` (always registry deploy), `--deploy-image-tag <ref>`, `--prompt-message` / `NUMZFLEET_AUTO_COMMIT_MESSAGE=0` for commit messages.

**If `docker pull` fails with `manifest unknown` after a push:** GitHub Actions may still be building (three images: frontend, backend, ERB). Confirm the **Production deploy** workflow's `build-and-push` job for that SHA is green, then run `python deployment/scripts/auto_deploy.py --skip-git` (or raise **`NUMZFLEET_IMAGE_BUILD_WAIT_SECONDS`** — default **210s** before SSH when images are expected; with migrations + images, `auto_deploy` floors at **180s** unless you set higher).

**Post-deploy verification (workstation):** After a successful SSH deploy, `auto_deploy` waits **`NUMZFLEET_POST_VERIFY_WAIT_SECONDS`** (default **60**), then **GET**s **`{origin}/health`** and **`{origin}/api/health`** from your machine with **no-cache** headers and a **cache-busting query** (force refresh through browsers/CDNs). Origin: **`NUMZFLEET_POST_VERIFY_ORIGIN`** if set; otherwise the **first non-loopback** entry in **`CORS_ORIGIN`** (comma-separated lists often put `https://numz.site` before `http://localhost:3002` — localhost alone would be skipped; set **`NUMZFLEET_POST_VERIFY_ORIGIN`** explicitly if needed). Override URLs with **`NUMZFLEET_POST_VERIFY_HEALTH_URL`** / **`NUMZFLEET_POST_VERIFY_API_HEALTH_URL`**. Disable with **`NUMZFLEET_POST_VERIFY=0`** or **`--skip-post-verify`**. Set **`NUMZFLEET_POST_VERIFY_STRICT=1`** to exit non-zero if probes fail after retries.

Full env list: comments in `auto_deploy.env.example` and **`python deployment/scripts/auto_deploy.py --help`** epilog (points here).

## Baseline backup (pre-migration snapshot, automatic)

`full-production-deploy.sh` runs this automatically, **before** migrations, as the real safety net: it
snapshots the DB at whatever SHA is currently live (read from `.last_deploy`), so if the new migration or
deploy fails, there's a restore point from *before* anything changed. You don't need to run it by hand as
part of a normal deploy — it's step 2 of the pipeline (see the diagram above).

To take an ad hoc snapshot at any other time (e.g. before a manual `psql` change):

```bash
./deployment/backup/baseline-backup.sh                   # uses last deployed SHA from .last_deploy
./deployment/backup/baseline-backup.sh <full-git-sha>    # explicit (recommended)
```

Output goes to `deployment/backups/<host>_<UTC-timestamp>_<sha12>/`:

- `numztrak_fuel.dump` — `pg_dump --format=custom` of `$DATABASE_URL` (read from `backend/.env`)
- `numztrak_fuel.dump.sha256` — checksum
- `metadata.json` — SHA, host, UTC timestamp, masked DB target, dump size

The folder is gitignored (`deployment/backups/.gitignore`). Copy the archive off the host (S3, rclone, etc.) for off-site safety. Restore is destructive and explicit:

```bash
pg_restore --clean --if-exists --no-owner --no-privileges --dbname="$DATABASE_URL" \
  deployment/backups/<run-dir>/numztrak_fuel.dump
```

## Rollback

**Automatic:** `full-production-deploy.sh` (the script both CI and the manual paths call) already rolls back
on its own — if migrations, deploy, or health verification fail, it immediately redeploys the previous SHA's
images and the workflow still fails so you know the intended release didn't ship. Production is left healthy
on the last-known-good SHA; nothing further to do.

**Manual drill:** re-deploys the **previous image SHA** recorded in `deployment/deploy/.deploy_history`. Neither path reverts DB migrations — migrations in this repo are additive, but if a release ships a destructive change, restore from the matching baseline snapshot **before** rolling back.

```bash
bash deployment/deploy/rollback.sh deployment/.env
```

Or pin a specific previous SHA:

```bash
bash deployment/deploy/deploy-from-registry.sh <previous_sha> deployment/.env
# If <previous_sha> predates the /api/health endpoint, the migrate+deploy script
# would fail the API probe; for a manual rollback verify health by hand:
curl -fsS https://<domain>/health && curl -fsS https://<domain>/api/health || true
```

After the drill, re-deploy the latest SHA to return production to its intended state and confirm forward recovery.

## Standard release workflow

One repeatable, fully automated path — no manual guesswork:

1. **Push** code to `main` (or run `.github/workflows/main.yml` manually via `workflow_dispatch`).
2. **CI quality gates** run first: fuel-api tests, migration-manifest validation, frontend build. Any failure stops here — nothing is built or pushed.
3. **CI builds and pushes** SHA-tagged images for `frontend`, `backend`, and `erb` to Docker Hub, then verifies the manifests exist.
4. **CI deploys**: SSHs to OCI and runs `promote-to-production.sh` → `full-production-deploy.sh`, which backs up the DB, runs migrations, pulls + starts the new images, and verifies health — with automatic rollback to the previous SHA if anything fails.
5. **CI verifies** edge + API health from GitHub's network as a final independent check.

Nothing further to do by hand. For the manual/break-glass path (bypassing CI), or to trigger it directly on the server:

```bash
./deployment/run-migrate-and-deploy.sh <full-git-sha>
```

### Operator release checklist (manual/break-glass path only)

- [ ] Confirm the SHA exists on the registry (CI job for that SHA succeeded).
- [ ] Confirm `deployment/.env` has the registry config (`REGISTRY_PROVIDER`, `REGISTRY_PREFIX` / `DOCKERHUB_USERNAME`).
- [ ] Confirm `backend/.env` has working `DATABASE_URL`, secrets, and production `CORS_ORIGIN`.
- [ ] Run `./deployment/run-migrate-and-deploy.sh <sha>`; confirm both health probes pass and log under `deployment/logs/` shows no DB or startup errors.
- [ ] Spot-check `https://<domain>/`, `https://<domain>/api/health`, `https://<domain>/traccar/api/server` (per [ROUTING.md](../ROUTING.md)).
- [ ] Confirm `:3000`, `:3002`, `:8082` are **not** reachable from a public network (only via SSH tunnel).
- [ ] Record the SHA, log path, and backup path (`deployment/deploy/full-production-deploy.sh` writes the pre-migration backup automatically) in the release notes.

## Build and push (CI or release machine)

GitHub Actions: [.github/workflows/main.yml](../.github/workflows/main.yml), `build-and-push` job (requires `DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN` secrets).

Manual (same tags CI produces):

```bash
bash deployment/push/build-release-images.sh <full-git-sha>
docker login
bash deployment/push/push-images.sh deployment/.env <full-git-sha>
```

## Local development (not production)

Use `./scripts/dev` on NumzLab (compose file `deployment/compose/docker-compose.dev.yml`) — **build-on-machine** for dev only. Do not use that flow for production servers.

## Legacy

Old alternate Dockerfiles are archived under [legacy/deployment-archived/deployment-docker](../legacy/deployment-archived/deployment-docker/) for reference only.
