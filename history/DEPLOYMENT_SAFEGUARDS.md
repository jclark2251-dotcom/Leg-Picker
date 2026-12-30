# Model Performance Lab & Historical Database — Deployment Safeguards (Stage 4.5)

> **Status: Local safeguards implemented. No remote migrations, secrets, or deployments have been executed.**

Target historical database: `leg-picker-history` (`ce896b72-bf03-451b-ac13-0ed3149fc4be`)  
Hard-blocked live database: `leg-picker-push` (`99dc6e92-c0f8-457c-8422-e392b93c21d4`)

---

## 1. Migration Tracking & Checksum Registry

`scripts/history-migrate.ts` tracks applied migrations in `hist_schema_migrations` (`WITHOUT ROWID`, 0 secondary indexes — zero impact on existing `hist_*` data tables):

| Order | Filename | Anchored SHA-256 Checksum |
|---:|---|---|
| 1 | `0001_initial_schema.sql` | `sha256:8d49626a0fafaad6b958c4f5879fb612c158aa265a79ade70d9ead1479545f7b` |
| 2 | `0002_model_lab_experiments.sql` | `sha256:799f890b37e080c0175ce9578a675c4f04390201b302821a99512c75020d942d` |
| 3 | `0003_model_lab_write_safety.sql` | `sha256:2890b5f8931d30e8ba97a455c9c21af168abb8fe2c91d60deadc3fa7a38833e6` |

- Any byte edit to a migration file causes a `checksum_mismatch` hard stop.
- Migration files are never auto-repaired, dropped, or recreated.
- `0003_model_lab_write_safety.sql` remains immutable and is never rewritten to appear idempotent; its three `ALTER TABLE ... ADD COLUMN` columns (`request_hash`, `dedupe_signature`, `revision`) are inspected via `PRAGMA table_info(mlab_experiments)`.
- Cloudflare D1 HTTP `/query` executes statements individually without a multi-request interactive transaction. If a migration fails mid-way, earlier statements remain committed, the migration is **not** recorded as applied, and the verifier classifies it as `partially_applied` and blocks re-execution until manual inspection.

---

## 2. Deployment Compatibility Matrix

| Database State | New Worker Behavior | Collector (`scripts/history-import.ts`) Behavior | Safe to Proceed? |
|---|---|---|---|
| `0001` only (`0002`, `0003` pending) | `GET /api/model-lab/evaluation` and `/predictions` work; `GET /models` & `/experiments*` fail (`500`, missing `mlab_*`); `POST`/`PATCH` fail closed (`503`) if `HISTORY_DAILY_WRITE_CAP` unset | Fails closed before writes with `SafetyError` (missing `mlab_daily_write_ledger`) | **NO** — apply `0002` and `0003` first |
| `0001` + `0002` (`0003` pending) | `GET /experiments` queries `request_hash`, `dedupe_signature`, `revision` (fails if columns missing); `POST`/`PATCH` fail closed (`503`) if cap unset | Fails closed before writes with `SafetyError` (missing `mlab_daily_write_ledger`) | **NO** — apply `0003` before deploying Worker or running collector |
| `0001` + `0002` + `0003` applied | All `GET` routes work; `POST`/`PATCH` stay disabled (`503 write_budget_unconfigured`) until `HISTORY_DAILY_WRITE_CAP` is set | Runs normally with shared daily write ledger | **YES** (deploy with cap unset first) |
| Worker deployed before migrations | Live betting/odds/push routes (`env.DB`) remain unaffected; `mlab_*` routes error until `0002` + `0003` applied | Fails closed until `0003` exists | **Avoid** — apply migrations first |
| Migrations applied, Worker deploy fails | Previous Worker ignores additive `mlab_*` tables completely; existing `hist_*` data untouched | Fails closed if old collector doesn't have `0003`, or uses `0003` safely if updated | **Safe** — roll back Worker (`wrangler rollback`), leave `mlab_*` tables idle |

---

## 3. Intended Production Order (Execute Only After Explicit Approval)

1. Remote backup (`wrangler d1 export leg-picker-history --remote`) and baseline inspection (`history/verify/verify_mlab_and_migrations.sql` / `scripts/history-migrate.ts --action=inspect`).
2. Record verified baseline for `0001_initial_schema.sql` once confirmed intact.
3. Apply `0002_model_lab_experiments.sql` **once** and verify.
4. Apply `0003_model_lab_write_safety.sql` **once** and verify (`PRAGMA table_info(mlab_experiments)` confirms all 3 columns).
5. Verify full remote schema (all tables, `WITHOUT ROWID`, indexes, unique constraint, 8 triggers, `hist_schema_migrations`, unchanged `hist_*` counts).
6. Deploy Worker while `HISTORY_DAILY_WRITE_CAP` remains **unset**.
7. Verify read-only endpoints (`GET /evaluation`, `/models`, `/experiments`, `/predictions`, plus `401`/`403`/`405` checks and `503` on `POST`/`PATCH`).
8. Only later, after separate approval, configure `HISTORY_DAILY_WRITE_CAP` and align the collector cap.

---

## 4. Daily Budget Alignment Recommendation (20,000 rows / UTC day)

Current state (unchanged in Stage 4.5):
- `worker/modelLabExperiments.ts`: reads `env.HISTORY_DAILY_WRITE_CAP` (currently **unset** in `wrangler.jsonc` — fails closed with HTTP `503`).
- `scripts/history-import.ts`: `DEFAULT_DAILY_WRITE_CAP = 5_000` (used for `daily`, `discover`, `test_sample`), `HARD_MAX_DAILY_WRITE_CAP = 45_000` (used when unspecified in other modes).
- `.github/workflows/history-import.yml`: input `daily_write_cap` defaults to **`"20000"`** (manual `workflow_dispatch` only; no `schedule:` trigger).

**Recommendation (for separate future approval):**
- Set Worker `HISTORY_DAILY_WRITE_CAP = "20000"` (leaving ample headroom under Cloudflare D1's 100,000 account-wide daily free-tier row writes for `leg-picker-push` and unexpected retries).
- Keep `.github/workflows/history-import.yml` default at `"20000"` (already aligned with the proposed budget — **no workflow edit required** for the 20,000 target!).
- Optionally keep `scripts/history-import.ts` `DEFAULT_DAILY_WRITE_CAP = 5_000` as a safer CLI fallback for ad-hoc local/manual invocations that omit `--daily-write-cap`, while always passing `--daily-write-cap="20000"` from the workflow and matching `HISTORY_DAILY_WRITE_CAP="20000"` on the Worker.
