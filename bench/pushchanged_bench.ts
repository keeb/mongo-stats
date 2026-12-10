/**
 * Datastore-unit writeback benchmark — the like-for-like counterpart to
 * bench/writeback_bench.py.
 *
 * Imports the REAL @keeb/mongodb-datastore sync service (the same source
 * behind published 2026.05.23.1; working tree verified clean) and times
 * `pushChanged()` directly. `pushChanged` takes no lock and runs no model
 * code — it is exactly the push work the posted before/after table measures,
 * so these numbers are comparable to that table (the "After" column).
 *
 * Scenarios are shaped with the service's own `markDirty()` — the same API
 * swamp-core calls — not by hand-editing the sidecar:
 *
 *   Push 1 modified / 1000        cold-push 1000 (untimed), modify 1,
 *                                 markDirty(it), time pushChanged  (pushOneRel)
 *   Writeback partitioned 10/50   cold-push 50, modify 10, markDirty each,
 *                                 time pushChanged                 (pushOneRel x10)
 *   Push 1000 cold                fresh cache (no sidecar => bulkInvalidated),
 *                                 time pushChanged                 (fullWalkPush)
 *   Push >200 dirty (full walk)   cold-push 1000, modify 250, markDirty(undefined)
 *                                 to force a full walk, time pushChanged
 *
 * Each sample uses a fresh scratch namespace (t_keeb_r_pcbench-*_*) in the
 * live `swamp` db and a fresh temp cache dir; both are dropped after.
 */
import {
  createSyncService,
} from "file:///home/keeb/git/mongodb-swamp-datastore/extensions/datastores/mongodb/sync.ts";
import { createClientFactory } from "file:///home/keeb/git/mongodb-swamp-datastore/extensions/datastores/mongodb/client.ts";
import type { MongoDatastoreConfig } from "file:///home/keeb/git/mongodb-swamp-datastore/extensions/datastores/mongodb/config.ts";
import { MongoClient } from "npm:mongodb@6.12.0";

const DATASTORE_REPO = "/home/keeb/git/mongodb-swamp-datastore";
// BENCH_MONGO_* point the bench at another cluster (e.g. a throwaway local
// replica set); the defaults are the live hancock cluster.
const URI = Deno.env.get("BENCH_MONGO_URI") ??
  "mongodb://hancock:27017/?replicaSet=rs0&authSource=admin";
const USERNAME = Deno.env.get("BENCH_MONGO_USERNAME") ?? "treehouse";
const DATABASE = Deno.env.get("BENCH_MONGO_DATABASE") ?? "swamp";
const TENANT = Deno.env.get("BENCH_MONGO_TENANT") ?? "keeb";
const REPEAT = parseInt(Deno.env.get("PC_REPEAT") ?? "7", 10);

function password(): string {
  const fromEnv = Deno.env.get("MONGO_PASSWORD");
  if (fromEnv) return fromEnv;
  const env = Deno.readTextFileSync(`${DATASTORE_REPO}/.env`);
  for (const line of env.split("\n")) {
    if (line.startsWith("MONGO_PASSWORD=")) return line.slice("MONGO_PASSWORD=".length).trim();
  }
  throw new Error("MONGO_PASSWORD not found");
}
Deno.env.set("MONGO_PASSWORD", password());

function cfgFor(ns: string): MongoDatastoreConfig {
  return {
    uri: URI, username: USERNAME, passwordEnv: "MONGO_PASSWORD",
    database: DATABASE, tenantId: TENANT, namespace: ns, defaultLockTtlMs: 30_000,
  };
}

async function writeFiles(cache: string, n: number, salt: string) {
  await Deno.mkdir(`${cache}/data/bench`, { recursive: true });
  for (let i = 0; i < n; i++) {
    // Distinct content per file => distinct blobs (no dedup masking work).
    await Deno.writeTextFile(`${cache}/data/bench/f${i}.txt`, `file-${i}-${salt}-${"x".repeat(48)}\n`);
  }
}

async function dropNamespace(client: MongoClient, ns: string) {
  const db = client.db(DATABASE);
  for (const s of ["_paths", "_blobs", "_locks"]) {
    await db.collection(`t_${TENANT}_r_${ns}${s}`).drop().catch(() => {});
  }
}

interface Sample { ms: number; pushed: number }

/** Build a fresh cache+namespace, optionally pre-push, then time one pushChanged. */
async function sample(
  client: MongoClient,
  files: number,
  prep: (svc: ReturnType<typeof createSyncService>, cache: string) => Promise<void>,
): Promise<Sample> {
  const ns = `pcbench-${crypto.randomUUID().slice(0, 8)}`;
  const cache = await Deno.makeTempDir({ prefix: "pc-cache-" });
  try {
    await writeFiles(cache, files, "v1");
    const svc = createSyncService(cfgFor(ns), createClientFactory(cfgFor(ns)), DATASTORE_REPO, cache);
    await prep(svc, cache);
    const t0 = performance.now();
    const pushed = await svc.pushChanged();
    const ms = performance.now() - t0;
    return { ms: Math.round(ms), pushed };
  } finally {
    await dropNamespace(client, ns);
    await Deno.remove(cache, { recursive: true }).catch(() => {});
  }
}

async function modify(cache: string, indices: number[]) {
  for (const i of indices) {
    await Deno.writeTextFile(`${cache}/data/bench/f${i}.txt`, `file-${i}-v2-${"y".repeat(60)}\n`);
  }
}

type PrepKind =
  | { kind: "cold" }
  | { kind: "incremental"; dirty: number }
  | { kind: "fullwalk"; dirty: number };

async function runScenario(
  client: MongoClient, label: string, files: number, prep: PrepKind,
): Promise<{ label: string; files: number; samples: number[]; pushed: number }> {
  const times: number[] = [];
  let pushed = 0;
  for (let r = 0; r < REPEAT; r++) {
    const s = await sample(client, files, async (svc, cache) => {
      if (prep.kind === "cold") return; // fresh cache => bulkInvalidated cold start
      // populate remote first (untimed), then dirty a subset
      await svc.pushChanged();
      const idx = Array.from({ length: prep.dirty }, (_, i) => i);
      await modify(cache, idx);
      if (prep.kind === "incremental") {
        for (const i of idx) await svc.markDirty({ relPath: `data/bench/f${i}.txt` });
      } else {
        await svc.markDirty({}); // undefined relPath => bulkInvalidated => full walk
      }
    });
    times.push(s.ms);
    pushed = s.pushed;
  }
  return { label, files, samples: times, pushed };
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
}

function main() {}

const client = new MongoClient(URI, {
  auth: { username: USERNAME, password: Deno.env.get("MONGO_PASSWORD")! },
  authSource: "admin",
});
await client.connect();
try {
  console.log(`pushChanged datastore-unit benchmark — ${REPEAT} samples/scenario\n`);
  const rows = [];
  rows.push(await runScenario(client, "Push 1 modified / 1000", 1000, { kind: "incremental", dirty: 1 }));
  console.log(`  ${rows[0].label}: median ${median(rows[0].samples)}ms`);
  rows.push(await runScenario(client, "Writeback partitioned (10/50 dirty)", 50, { kind: "incremental", dirty: 10 }));
  console.log(`  ${rows[1].label}: median ${median(rows[1].samples)}ms`);
  rows.push(await runScenario(client, "Push 1000 cold", 1000, { kind: "cold" }));
  console.log(`  ${rows[2].label}: median ${median(rows[2].samples)}ms`);
  rows.push(await runScenario(client, "Push >200 dirty (full walk)", 1000, { kind: "fullwalk", dirty: 250 }));
  console.log(`  ${rows[3].label}: median ${median(rows[3].samples)}ms`);

  const w = Math.max(...rows.map((r) => r.label.length));
  const bar = "=".repeat(w + 40);
  console.log("\n" + bar);
  console.log(`${"Scenario".padEnd(w)}  ${"metric".padStart(9)}  ${"pushed".padStart(6)}  ${"median".padStart(8)}  ${"range(ms)".padStart(10)}`);
  console.log("-".repeat(w + 40));
  for (const r of rows) {
    const rng = `${Math.min(...r.samples)}-${Math.max(...r.samples)}`;
    console.log(`${r.label.padEnd(w)}  ${"writeback".padStart(9)}  ${String(r.pushed).padStart(6)}  ${(median(r.samples) + "ms").padStart(8)}  ${rng.padStart(10)}`);
  }
  console.log(bar);
  console.log(`\nsource: ${DATASTORE_REPO} sync.ts (== published 2026.05.23.1)`);
  console.log("metric = pushChanged() wall time; no core lock, no model exec —");
  console.log("the datastore-unit number comparable to the posted before/after table.");
} finally {
  await client.close();
  // The datastore caches one MongoClient per process (client.ts) and has no
  // close hook, so its pool would keep the process alive forever.
  Deno.exit(0);
}
void main;
