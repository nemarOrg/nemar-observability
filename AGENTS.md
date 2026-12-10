# nemar-observability - Development Instructions

> Tool-agnostic project instructions for any coding agent (Codex, Cursor, Copilot, Claude Code...). Claude Code reads this via `@AGENTS.md` in `CLAUDE.md`.

## Project Context

**Purpose:** Operational observability dashboard for NEMAR, served at **`dashboard.nemar.org/observability`** (sibling of the legacy `/citations` dashboard). It reports dataset + pipeline health at a glance — public vs private counts, % with a downloadable archive, failed/pending Zarr conversions, OpenNeuro import backlog, staleness, edge traffic, and which datasets are actually read — and lets admins drill into the exact list of items that need attention.

**Tech Stack:** TypeScript, Bun, Hono on Cloudflare Workers, Biome (lint/format). No Python runtime. (Hono, matching the nemar-cli backend, gives a native `scheduled()` cron + D1 access; the UI is one server-rendered HTML page with a small client script — no SPA framework needed.)

**Architecture:** One Cloudflare Worker does UI + API + an hourly cron. It is a *reader*:
- binds nemar-cli's D1 (`nemar-db`) **read-only** for dataset/pipeline aggregates and admin drill-downs;
- queries the Cloudflare **Analytics Engine** `nemar_access_metrics` dataset (written by nemar-cli's data-plane) via the account-scoped AE SQL API for access metrics;
- keeps its own small D1 (`nemar-observability-db`) for snapshot history and pushed pipeline sections;
- delegates the admin check to `api.nemar.org` `GET /users/me` (never reproduces nemar-cli's token hashing).

It is mounted via a Worker route `dashboard.nemar.org/observability*` layered over the existing `nemar-dashboard` Cloudflare **Pages** project (Worker routes take precedence per path, so `/citations` is untouched).

```
src/
├── index.ts           # worker entry: { fetch: app.fetch, scheduled } + Hono route mounting
├── lib/
│   ├── schema/        # versioned MetricSnapshot schema (JSON Schema + TS types) — the pluggable-pipeline standard
│   ├── metrics/       # snapshot compute: D1 aggregates + AE SQL queries -> sections
│   ├── auth.ts        # admin check via api.nemar.org /users/me delegation
│   └── store.ts       # nemar-observability-db reads/writes (snapshot history, pushed sections)
├── routes/
│   ├── api.ts         # /api/snapshot, /api/snapshot/history, /api/drilldown/:key, /api/sections/:key
│   ├── ui.ts          # GET /observability -> renderDashboardPage() assembles the HTML page
│   └── dashboard/     # page modules: styles (tokens, chrome) + client script parts (usage, reach, overview, snapshot, and `mirror`, the OpenNeuro mirror card); the recorded-hours explorer is `channels` (pure arithmetic and checks, shared with the client script) and `explorer` (markup and drawing), and sits in "What does NEMAR hold?" between the catalog cards and the Dataset size card; `modality` holds what the explorer and that card's tabs share (the tab strip, and the website's recording-type colors as tones)
└── cron.ts            # scheduled() handler: recompute snapshot hourly
```

### The metrics standard (why this repo exists)

Every metric is a headline number (a total, or a percent like "% with archive"); each tile can drill into the list of datasets behind it. Pipelines contribute **sections** to one versioned `MetricSnapshot` schema (`src/lib/schema/`). Two contribution modes:
- **pull** — the hourly cron computes built-in sections it knows (`datasets`, `sizes`, `archive`, `zarr`, `imports`, `openneuro_mirror`, `publication`, `access`, `cf`, `users`) from `nemar-db`, Analytics Engine, and Cloudflare zone analytics. `openneuro_mirror` (time to publish and availability of the public OpenNeuro mirrors) reproduces nemar-cli's `services/publish-metrics.ts` rule in `src/lib/openneuro-publish.ts`, and reads "not yet available" while nemar-db lacks the tables of nemar-cli migration 0179. (`sync` was retired with nemar-cli migration 0053 but stays reserved so a pushed section cannot recycle the key.)
- **push** — an external pipeline (future data-processing / QA) `POST`s a schema-conformant section to `/observability/api/sections/:key` (token-auth); it is stored and merged into the snapshot. Adding a pipeline never requires changing the dashboard core. The first-party pushed sections are `egress` and `storage`, collected on nemaring by `scripts/push-s3-*.ts` through `ops/with-collector-secrets.sh`, `website` (daily page views), pushed hourly from nemaring by the nemar-umami repo's `push/push-section.sh`, and `recordings` (hours of recorded data by modality and exact channel count, carried in the section's optional `channel_hours` payload), collected on nemaring three times a day (06:50, 12:50 and 18:50 UTC, after the hourly `nemar-db` export) by `scripts/push-zarr-recordings.ts` from the public Zarr indexes and judged by `/health` through the section rules only (no daily series; `EXPECTED_SECTION_MAX_AGE_MS` in `src/lib/freshness.ts`; with runs every 6 to 12 hours the 26-hour allowance tolerates a missed run or two); each has its own entry in `OBS_INGEST_TOKENS_JSON` (README, "Installing the collectors on nemaring" and "Installing the recordings collector").

### Privacy boundary
Public snapshot (the tiles) carries **headline numbers only, no private dataset IDs**.

**The dashboard page has zero auth and zero writes** (#8). It holds no credential, so a spoof of this origin has nothing to steal and nothing to trigger. Every admin action lives in the website portal at `app.nemar.org/admin`, behind an HttpOnly host-scoped session cookie; tiles with a `drilldown` key link there. The writes on this Worker are the token-gated `POST /api/sections/:key` pipeline push, the cron, and three small tables the public `GET /api/embeds` writes: a per-minute query budget row (`embed_query_budget`) it claims its Analytics Engine queries from, a one-minute copy of the already-public data for the page's preset windows (`embed_preset_answers`), and a ten-second claim so one isolate computes a window at expiry (`embed_preset_claims`). Neither holds a credential or changes NEMAR state (ADR 0002).

`GET /api/drilldown/:key` survives as an admin-only (Bearer, delegated `/users/me`) **programmatic** endpoint — the page never calls it. Phase 3 (#13) removes it, along with `resolveAdmin` and `NEMAR_API_BASE`, once the website carries equivalent dataset-health lists (phase 2: nemar-cli#1032 + website#195).

`test/no-write-surface.test.ts` asserts both halves: the removed routes stay 404, and the rendered page contains no `localStorage`/`Authorization`/`Bearer`. Do not reintroduce a mutation or a credential here.

## Key facts (NEMAR ecosystem)

- **SCCN Cloudflare account only.** Account id `da8d7a2a8680dab01592bbbc6f67f12c`. All CF ops via `npx cfman wrangler --account sccn -c wrangler.toml`. Unset `CLOUDFLARE_API_TOKEN` first (`env -u CLOUDFLARE_API_TOKEN ...`); pass `CLOUDFLARE_ACCOUNT_ID=da8d...` if wrangler can't resolve the account.
- **Shared D1 (read-only):** `nemar-db`, database_id `009b1a44-a385-4ecf-812d-ec8341587cb5`. **Never** add `migrations_dir` for it — nemar-cli owns its schema. Only `SELECT`.
- **Snapshot counts must match the rest of NEMAR.** Exclude folded catalog rows (`owner_user_id != -1`) and sandbox (`is_sandbox = 0 OR is_sandbox IS NULL`); "public" = `status='active' AND visibility='public'` (matches nemar-cli `GET /datasets` and `/admin/stats`).
- **Source columns** (in `nemar-db.datasets`, all indexed): `visibility`, `status`, `concept_doi`, `zarr_status`, `archive_status`, `archive_skip_reason`, `license_tier`, `modalities`, `file_size`, `last_activity_at`. Archive + access instrumentation lives in nemar-cli (epic #695 / issue #696).
- **Archives are not generated above 100 GB.** nemar-cli #752 records this in `archive_skip_reason` and leaves `archive_status` **NULL**, so any predicate keyed on `archive_status` alone counts a deliberate skip as a missing archive. Always pair the two: "missing" means `archive_skip_reason IS NULL AND archive_status != 'ready'`, and the denominator for archive coverage is published **minus** skipped.
- **The snapshot cron runs at :47, not earlier.** nemar-cli's `nemar-db-backup` workflow exports `nemar-db` every hour (its Actions cron starts at :00 but the exports land between about :10 and :40), and D1 rejects every other query during an export with `Currently processing a long-running export`. A `:17` cron hit that lock most days (21 of ~720 snapshots in 30 days, every section error the same lock). `buildSnapshot(env, CRON_RETRY)` also waits out a locked read for about 5 minutes; request-path recomputes do not retry.
- **Collectors on nemaring self-update and retry.** Egress runs hourly at :15 UTC, storage at 08:45 and 14:45 UTC, recordings at 06:50, 12:50 and 18:50 UTC; each run first starts `nemar-observability-update.service`, which resets the checkout to `origin/main` (`ops/update-checkout.sh`), so merging is the deploy; if it cannot update for a day the collector publishes a `*.collector.code_stale` error metric, and for egress, storage and recordings `/health` goes red. Only a change under `ops/systemd/` needs `sudo /opt/nemar-observability/ops/install-units.sh`. Never run `git` as root in that checkout. `/health` goes 503 when the egress, website page-view (`website/pageviews`) or, once seeded, edge request (`cf/requests`) series lacks a closed UTC day six hours after midnight (or never arrived, in production), when a first-party section (`egress`, `storage`, `recordings`, and `website` from the Umami pusher in the nemar-umami repo, hourly at :07) has had no successful run for 26 hours (`ingested_sections.last_ok_at`; one failed run does not count once the collector has succeeded at least once) or reports `*.collector.code_stale`, or never arrived (in production), or when Umami is misconfigured (production requires it), unreachable at check time after two tries, or has had no event for six hours. The `website` pusher is not one of the self-updating collectors: it runs from a user crontab in `/opt/nemar-umami` (nemar-umami README, section 5), which is updated by hand (`git pull --ff-only`) and publishes no `code_stale` metric, so a stale checkout there shows up only through the series and 26-hour rules. Third-party pushed sections are never judged by health, and neither are the Umami event series (`website/event_*`, including the nine of website 0.2.51, tracked from 2026-12-11) or the pusher's own `collector_health` display level (a warning is delivered data; failure means it did not post). The deploy job fails only on Worker-owned health facts and warns on the rest.
- **Daily series are the permanent record, and a settled day is written once.** `daily_series_points` is never pruned; the edge keeps only 30 days, so the cron stores the zone-wide daily request total as `cf/requests` from `httpRequests1dGroups` (the headline's dataset), one ranged call per run covering the open day and any day missing or not yet settled (`src/lib/request-series.ts`; settled = written 6 hours after the day closed). `cf_daily_host` is only the per-host window and is pruned. Every daily point write (cron and pushers) never lowers a closed day (`POINT_UPSERT_VALUE` in `src/lib/store.ts`), so a zero-filled or partial re-send cannot erase history; a real downward correction needs a manual SQL fix. `cf/requests` is in `EXPECTED_SERIES` with `seededByCron`: absent is tolerated (the cron only runs after a deploy), stalled is a health fault (if the zone analytics token is never configured the series is never seeded, and only the `cf` section error reports that).
- **Signal viewer embed loads are a second Analytics Engine dataset.** `EMBED_AE_DATASET` names it (`nemar_website_embeds` in production, `nemar_website_embeds_dev` for `env.dev`, which also takes staging and website preview traffic; `test/wrangler-datasets.test.ts` pins both, because an unwritten dataset answers 200 with no rows). The layout is a contract with website ADR 0024 (`blob1` dataset id, `blob2` embedding hostname or empty, `blob3` kind `iframe`/`document`/`none`/`other`). Same `CF_ANALYTICS_TOKEN`, same `SUM(_sample_interval)` rule, and `queryAe` rejects a 200 with no `data` array. The cron keeps loads per UTC day and kind in `embed_daily_loads` (never pruned, a settled day is written once, a closed day never goes down and a lower re-read is not even stamped) and records each attempt in `embed_sync_status`; no health rule, because zero embeds is normal. **Embedding hostnames are never shown on the public page** (`Referer` is client-controlled): the public answer is counts, and the host list is the bearer-only drill-down `embed-sites`. Datasets are named only if `PUBLIC_MANAGED` says they are public now. The public `/embeds` endpoint spends Analytics Engine queries from a shared per-minute budget in D1, because Cloudflare's 1,200 requests per five minutes API limit locks out every call on the token. ADR 0002 has the rules and the reasons; `src/lib/embeds.ts` and `src/lib/embed-lists.ts` are where they live. First-party viewer figures are the Umami `viewer_open` and `viewer_interaction` events (recorded unless the visitor has opted out), and the page never adds them to embed loads.
- **AE sampling:** aggregate access metrics with `SUM(_sample_interval)`, never `COUNT(*)`.
- **AE blob layout** is a contract with nemar-cli's `buildAccessDataPoint`: `blob1` dataset_id, `blob2` source, `blob3` detail (`index`/`metadata`/`chunk` for zarr). Never sum across `blob3` — index.json crawling dwarfs real data reads.
- **S3 storage (`storage`) is a gauge.** `BucketSizeBytes` and `NumberOfObjects` are daily point-in-time values: push them as snapshot metrics only, never as a `daily_series` (week and month views add values); the trend is `/snapshot/history`. Report the newest UTC day that has both `StandardStorage` and the object count, summing every `StorageType` reported that day; a class missing that day held no data. The CloudWatch key allows only `GetMetricData` (no `ListMetrics`), so storage classes are enumerated, not discovered.
- **Zone analytics** needs `CF_ZONE_ANALYTICS_TOKEN` (Zone > Analytics > Read on nemar.org; account-level Analytics Read does NOT cover it). `httpRequestsAdaptiveGroups` is the only host-dimensioned dataset and rejects windows wider than 1 day, so per-host data is accumulated daily into `cf_daily_host`. Exclude `rate-limit.internal`, and never sum daily uniques into a window total.
- **Recorded hours (`recordings`) come from the public Zarr indexes, not from `nemar-db`.** `scripts/push-zarr-recordings.ts` lists public datasets from the anonymous `GET https://api.nemar.org/datasets` and reads `https://nemar.s3.us-east-2.amazonaws.com/<id>/zarr/index.json` for each (no AWS key; S3 answers 403, not 404, for a missing key). The catalog is not trusted to be complete (page to an empty page, distinct ids must equal `total_count`, refuse `fallback`/`warning`, wait out about five minutes of 5xx because it reads the `nemar-db` the hourly export locks from about :10 to :40, so every timer slot and retry is after :40). It runs on nemaring because one index is over 300 MB, so indexes are streamed (`scripts/lib/json-stream.ts`: entry cap 16 MiB, depth 64, no repeated root key, a per-index deadline and byte cap), never `JSON.parse`d whole, and each dataset's summary is cached by index ETag under the service's `StateDirectory` (safe to delete; a failed ETag check makes the dataset unavailable for that run, a stale summary is never reused, an index readable before and missing now is unavailable, and the unreadable datasets are also weighed by their last-known hours). Only index `format_version` 3 is read and `store_count` must match. Count raw recordings only (skip `derived` and non-`raw` source trees); attribute each group to its own modality under the contract's plain-name rule (a `MISC` group takes its datatype folder, `ecg/` gives `ECG`; a name outside the rule is unmeasured, never a 422); within one store and modality take the longest group and the most channels, never a sum. The headline `recordings.hours` counts each recording once so it compares with nemar-db's durations, and the per-modality totals can add up to more. The collector scripts stay dependency-free (no zod; `assertChannelHours` repeats the section contract and an 80-row table checks it against the real schema, and `MODALITY_NAME` is tied to the schema source by a test), and carry no dataset identifiers in the payload. The push retries 5xx, 429 and network failures (opt-in `PostOptions` of the shared `postSection`; egress and storage keep their single attempt), and nothing after a successful push may throw, because the runner answers any error with a failure status that replaces the stored section.
- **The collector wrapper is shared, so a merge reaches egress and storage at their next run.** `ops/with-collector-secrets.sh` and `ops/collector-profiles.sh` (one table of which known token, AWS key, state directory and egress setting each collector is denied; a deny-list, so an unlisted secret in the Infisical path reaches every collector until it is listed; `test/collector-env.test.ts` runs it, and the whole wrapper with stand-in tools, under every bash, including 3.2) are updated to `origin/main` before each run of every collector, so after a merge that touches them watch the next egress and storage journal. The new units (`nemar-observability-recordings.*`) are the only part that waits for `install-units.sh`.

## Reading the shared documentation, and what to do when you cannot

`docs.nemar.org` is the canonical surface for anything about the NEMAR platform rather than about
this repository (nemar-cli ADR 0057). Public pages need nothing; fetch the URL. **Every page also
has a Markdown mirror at the same path plus `.md`**, which is what to fetch if you are a program,
and `https://docs.nemar.org/llms.txt` indexes them.

```bash
curl -s https://docs.nemar.org/platform/hosts-and-routes.md
```

Pages under `/admin/` are gated: `nemarOrg/docs` is private at source and the gate admits the
`admin` and `owner` roles only. An admin holding a NEMAR CLI key reads one without a browser:

```bash
nemar admin docs admin/operations/systems-inventory
```

**If you cannot read something you need, open the issue anyway.** Losing read access must not
cost you the ability to report a problem. File it on the relevant repository, say plainly what
you could not read and what you were trying to do, and tag **`@nemarOrg/admins`**. Someone with
access will either answer or open the page for you.

Escalation replaces read access. **Silence does not.** A blocked agent that stops without saying
so is the failure mode this instruction exists to prevent.

## Environment Setup
```bash
bun install
bun run dev          # wrangler dev (local worker)
bun test             # real tests only, no mocks
bun run biome check --fix .
bun run typecheck    # tsc --noEmit
```

## Deploy (SCCN)

**Merging to `main` deploys to production** via `.github/workflows/deploy.yml`: gate (lint/typecheck/test) -> `d1 migrations apply` on `nemar-observability-db` -> `wrangler deploy` -> post-deploy verification that `/health` is `ok` and the snapshot has no `section_errors`. Manual `workflow_dispatch` targets dev. Requires repo secrets `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` (same names nemar-cli uses).

Hand deploy, if CI is unavailable — dev first, then prod:
```bash
env -u CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID=da8d7a2a8680dab01592bbbc6f67f12c \
  npx cfman wrangler --account sccn deploy -c wrangler.toml --env dev
```
Remember the migration; the Worker degrades but does not self-heal if `OBS_DB` is behind:
```bash
env -u CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID=da8d7a2a8680dab01592bbbc6f67f12c \
  npx cfman wrangler --account sccn d1 migrations apply nemar-observability-db --remote -c wrangler.toml
```

**Verifying a deploy:** `/observability/api/snapshot` is the snapshot the hourly cron last stored, so right after a deploy it is still the PREVIOUS build's until the next cron run, and its `max-age=60` lets a browser keep it. Cloudflare does not cache these Worker responses at the edge (no `cf-cache-status` or `age` header is sent, probed 2026-10-05 on `/snapshot`, `/audience`, `/timeseries` and `/embeds`), so the `s-maxage` values are only a hint. Always cache-bust (`?cb=$(date +%s)`) when checking. `/health` is `no-store` and safe to read directly.

## Monitoring

`.github/workflows/health-monitor.yml` polls `/observability/health` every 15 min, opens a single `health-alert` issue while unhealthy (commenting rather than duplicating), and closes it on recovery. The decision logic is `scripts/check-health.ts` (unit-tested), not YAML.

GitHub Actions `schedule` is best-effort and gets disabled after 60 days of repo inactivity, so this is a safety net for multi-hour outages, **not a pager**. An external monitor is still the right long-term answer.

## Development Workflow
1. Check `.context/plan.md` for current phase/tasks.
2. Branch: `gh issue develop <n>` (epic nemarOrg/nemar-cli#695).
3. Code to `.rules/` standards (Bun, Biome, no mocks).
4. Test with `bun test` (real D1 via bun:sqlite / wrangler; no mocks).
5. Atomic commits, <50 chars, no emojis, **no AI attribution**.
6. PR, then `/review-pr`; address all findings; never merge until CI is green.

## [NEVER DO THIS]
- Never use `npm`/`npx` for project deps; use Bun. (CF ops use `npx cfman wrangler` — that one exception is the documented SCCN path.)
- Never add a Python runtime/CI/install dependency (Python tooling lives in sibling repos).
- Never write to `nemar-db` or add its `migrations_dir`; it is read-only here.
- Never put private dataset IDs in the public snapshot; they belong only in admin drill-downs.
- Never use mocks, stubs, or fake data in tests.
- Never commit secrets, `.env`, or CF tokens.
- Never use emojis in commits, PRs, or code.

## Rules Reference
- `.rules/typescript.md` - TypeScript/Bun/Biome standards
- `.rules/testing.md` - NO MOCK policy
- `.rules/code_review.md` - PR review process
- `.rules/git.md` - Commit/branch standards
- `.rules/ci_cd.md` - GitHub Actions
- `.rules/documentation.md` - Docs standards

## Context Files
- `.context/plan.md` - phases and tasks
- `.context/ideas.md` - design decisions
- `.context/research.md` - investigations (data sources, CF specifics)
- `.context/scratch_history.md` - failed attempts and lessons
- `.context/decisions/` - ADRs

---
Remember: this dashboard is a thin reader + a standard. Keep the schema stable; push the heavy lifting (instrumentation) to where the data is produced.
