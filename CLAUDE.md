A swamp repo that measures and garbage-collects the shared `@keeb/mongodb-datastore` on 10.0.0.12. It stores nothing of its own — it exists to report on the *other* repos that share that datastore.

## Job loop
Interpret intent → compile to swamp workflows or model methods → measure with `/swamp-data-query`. Swamp is your runtime; it gives you perfect memory of everything that has ever run. It is also your agency. Anything you want to do, you do through swamp. Don't grep disk or read source to verify — query data.

You may be tempted to pipe to python, jq, grep, tail, cat, or any combination of that. DO NOT DO THAT. Swamp gives you the data you want. In the way you want it. Every time. You will mess it up. And it will annoy me. And when I get annoyed I call you names.

"My stats" / "the stats here" ALWAYS means the measured datastore and its writer repos — never this repo's local `.swamp/data`.

## Methods + workflow (compile targets)
One instance: `treehouse` (`@keeb/mongodb`, db `swamp`, URI from `vault.get("mongo", "uri")`). Two datastore methods layered on the base model (diagnose/query/find_user/find_related/insert — see the mongodb skill):
- `swamp model method run treehouse datastore_stats` — per-namespace active/deleted files, logical bytes by subdir, blob store size + count, locks. `--input namespace=<ns>` (or `tenantId=`) to scope.
- `swamp model method run treehouse datastore_gc --input dryRun=true` — preview gc per namespace from a janitor mirror. Drop `dryRun` to actually tombstone.
- `swamp workflow run datastore-gc [--input dryRun=true]` — baseline stats → gc every namespace → verify stats, so the before/after delta is durable data.

Every method overwrites the instance's `queryResults` resource — stats land under key `queryResults`, gc under `gcResults`.

When the user asks for the stats / how big the datastore is
1. `swamp model method run treehouse datastore_stats` — aggregate every namespace server-side.
2. `swamp data query 'modelName == "treehouse" && name == "queryResults"' --select 'attributes.totals'` — read totals back. Add `attributes.repos` for the per-namespace breakdown.

When the user asks what a gc would reclaim
1. `swamp workflow run datastore-gc --input dryRun=true` — pull + `swamp data gc --dry-run` per namespace, mutates nothing.
2. Report `gc.versionsDeleted` / `bytesReclaimed`, and say plainly that blob bytes are untouched: the datastore NEVER deletes blobs — gc only soft-tombstones `_paths`, `_blobs` is append-only forever, and ~99.5% of the ~388 GB blob store is already orphaned. Nothing here shrinks it.

When the user asks you to actually gc
1. `swamp workflow run datastore-gc` — baseline → gc → verify.
2. `swamp data query 'modelName == "treehouse" && name == "gcResults"' --select 'attributes.totals'` — read `tombstoned` / `errors`. Sync counters LIE about tombstones (`filesPushed` reports 0 while tombstoning 160k paths), so trust this re-count, never the CLI counter.
3. GC needs a COMPLETE mirror — `datastore_gc` cold-pulls into `~/.swamp/gc-janitor/<tenant>__<ns>/` for exactly this reason. A partial mirror sweep-tombstones everything unhydrated.

## Reference
- Base `@keeb/mongodb` model: mongodb skill (`.claude/skills/mongodb/SKILL.md`).
- Datastore internals: `~/git/mongodb-swamp-datastore/extensions/datastores/mongodb/`.
- Writer repos per namespace, hosts, GC baselines: memory `datastore-writer-repos`; GC sequence + footguns: `datastore-gc-procedure`.
- Datastore-unit + end-to-end benchmarks against the real source: `bench/`.
- Method params: `swamp model method describe treehouse` — fetch, don't memorize.
