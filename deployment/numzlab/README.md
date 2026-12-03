# NUMZFLEET production on NumzLab: release tooling

Reference copies (no secrets) of the scripts that run production releases on **NumzLab**. The live copies are in
`/srv/projects/numzfleet-prod/bin/` on NumzLab (backed up nightly with the `fleetprod` config set); they are copies, not links,
on purpose: production release tooling must not change when someone switches branches in the development working copy.
**Keep both in sync** (edit here, then `cp` to the NumzLab project dir, or the other way round, and commit).

| File | Purpose |
|------|---------|
| `bin/compose` | `docker compose` for the `numzfleet-prod` project (pins project name, env file and the NumzLab override) |
| `bin/deploy` | `check` / `rehearse` / `deploy <40-hex-sha>`: registry images, baseline dump, SQL migrations (the two legacy baselines are skipped), recreate app services, health gate, automatic rollback. Exit codes in its header |
| `bin/auto-deploy` | Pull-based release watcher: newest commit on `main` whose three images exist -> `rehearse` -> `deploy`; remembers failures; honours `DEPLOY_PAUSED` and a backup-window block; sends ntfy alerts. `--dry`, `--status` |
| `systemd/numzfleet-prod-autodeploy.{service,timer}` | Runs `bin/auto-deploy` every 5 minutes as user `numz14` |

Why pull: NumzLab is behind NAT and its SSH must stay unreachable from the Internet, so GitHub Actions cannot deploy to it.
CI only builds images; see `deployment/REGISTRY_DEPLOY.md` ("Release on NumzLab").

Install on a rebuilt NumzLab (after the stack exists under `/srv/projects/numzfleet-prod`, see the NumzLab host rebuild runbook):

```bash
cp bin/* /srv/projects/numzfleet-prod/bin/
sudo install -m 644 systemd/* /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now numzfleet-prod-autodeploy.timer
/srv/projects/numzfleet-prod/bin/auto-deploy --dry       # should say "up to date at <tag>"
```

Not in the repo (live only): `local/compose.override.yml` (NumzLab ports, limits), `backend/.env`, `deployment/.env`, `local/traccar.xml.template`
(contain secrets or generated passwords; restored from the nightly `fleetprod` config backup).
