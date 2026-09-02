/**
 * Lazy-hydration pull benchmark — measures the @keeb/mongodb-datastore sync
 * service's pullChanged() in two modes against a REAL namespace:
 *
 *   full     pullChanged()                  — downloads everything (baseline)
 *   lazy     pullChanged({metadataOnly})    — skips data/.../raw content
 *
 * Both run into a fresh temp cache (cold start, no sidecar). This drives the
 * extension directly because the installed swamp predates lazy hydration —
 * core has no --hydration-strategy lazy flag and its DatastoreSyncService
 * interface lacks metadataOnly/hydrateFile, so it cannot exercise issue #8
 * end-to-end. The pull work measured here is exactly what core's setup pull
 * would invoke once swamp ships swamp-club#440.
 *
 * Read-only against the remote: pull never writes to mongo. Default target is
 * slate's proxmox-manager-slate namespace (~164k files, ~80k raw).
 */
import { createSyncService } from "file:///home/keeb/git/mongodb-swamp-datastore/extensions/datastores/mongodb/sync.ts";
import { createClientFactory } from "file:///home/keeb/git/mongodb-swamp-datastore/extensions/datastores/mongodb/client.ts";
import type { MongoDatastoreConfig } from "file:///home/keeb/git/mongodb-swamp-datastore/extensions/datastores/mongodb/config.ts";

const DATASTORE_REPO = "/home/keeb/git/mongodb-swamp-datastore";
const URI = "mongodb://hancock:27017/?replicaSet=rs0&authSource=admin";
const NAMESPACE = Deno.env.get("NS") ?? "proxmox-manager-slate";

function password(): string {
  const env = Deno.readTextFileSync(`${DATASTORE_REPO}/.env`);
  for (const line of env.split("\n")) {
    if (line.startsWith("MONGO_PASSWORD=")) {
      return line.slice("MONGO_PASSWORD=".length).trim();
    }
  }
  throw new Error("MONGO_PASSWORD not found");
}
Deno.env.set("MONGO_PASSWORD", password());

const cfg: MongoDatastoreConfig = {
  uri: URI,
  username: "treehouse",
  passwordEnv: "MONGO_PASSWORD",
  database: "swamp",
  tenantId: "keeb",
  namespace: NAMESPACE,
  defaultLockTtlMs: 30_000,
};

async function dirStats(
  root: string,
): Promise<{ files: number; bytes: number; raw: number; meta: number }> {
  let files = 0, bytes = 0, raw = 0, meta = 0;
  const walk = async (dir: string) => {
    for await (const e of Deno.readDir(dir)) {
      const p = `${dir}/${e.name}`;
      if (e.isDirectory) {
        await walk(p);
      } else if (e.isFile) {
        if (e.name.startsWith(".datastore-sync-state")) continue;
        const st = await Deno.stat(p);
        files++;
        bytes += st.size;
        if (e.name === "raw") raw++;
        if (e.name === "metadata.yaml") meta++;
      }
    }
  };
  await walk(root).catch(() => {});
  return { files, bytes, raw, meta };
}

function mb(bytes: number): string {
  return (bytes / 1024 / 1024).toFixed(1) + " MB";
}

async function runPull(label: string, metadataOnly: boolean) {
  const cache = await Deno.makeTempDir({ prefix: `hyd-${label}-` });
  try {
    const svc = createSyncService(cfg, createClientFactory(cfg), DATASTORE_REPO, cache);
    const t0 = performance.now();
    const changed = await svc.pullChanged(metadataOnly ? { metadataOnly: true } : undefined);
    const ms = Math.round(performance.now() - t0);
    const s = await dirStats(cache);
    return { label, ms, changed, cache, ...s };
  } catch (err) {
    await Deno.remove(cache, { recursive: true }).catch(() => {});
    throw err;
  }
}

console.log(`hydration pull benchmark — namespace=${NAMESPACE}\n`);

const full = await runPull("full", false);
console.log(
  `  full:  ${full.ms}ms  files=${full.files}  ${mb(full.bytes)}  raw=${full.raw}  meta=${full.meta}`,
);
await Deno.remove(full.cache, { recursive: true }).catch(() => {});

const lazy = await runPull("lazy", true);
console.log(
  `  lazy:  ${lazy.ms}ms  files=${lazy.files}  ${mb(lazy.bytes)}  raw=${lazy.raw}  meta=${lazy.meta}`,
);

// Catalog parity + on-demand hydrate of one raw file the lazy pull skipped.
const svc = createSyncService(cfg, createClientFactory(cfg), DATASTORE_REPO, lazy.cache);
let hydrated: { rel: string; ok: boolean; existedBefore: boolean } | null = null;
const findRawSibling = async (dir: string): Promise<string | null> => {
  for await (const e of Deno.readDir(dir)) {
    const p = `${dir}/${e.name}`;
    if (e.isDirectory) {
      const got = await findRawSibling(p);
      if (got) return got;
    } else if (e.name === "metadata.yaml") {
      // Sibling raw path, cache-relative.
      const rel = `${dir}/raw`.slice(lazy.cache.length + 1);
      return rel;
    }
  }
  return null;
};
const rawRel = await findRawSibling(`${lazy.cache}/data`).catch(() => null);
if (rawRel && svc.hydrateFile) {
  const before = await Deno.stat(`${lazy.cache}/${rawRel}`).then(() => true).catch(() => false);
  const ok = await svc.hydrateFile(rawRel);
  hydrated = { rel: rawRel, ok, existedBefore: before };
}
await Deno.remove(lazy.cache, { recursive: true }).catch(() => {});

console.log("\n" + "=".repeat(60));
const speedup = ((1 - lazy.ms / full.ms) * 100).toFixed(0);
const diskCut = ((1 - lazy.bytes / full.bytes) * 100).toFixed(0);
console.log(`setup time:   ${full.ms}ms -> ${lazy.ms}ms   (${speedup}% faster)`);
console.log(`disk:         ${mb(full.bytes)} -> ${mb(lazy.bytes)}   (${diskCut}% smaller)`);
console.log(`catalog:      ${lazy.meta}/${full.meta} metadata.yaml present (parity)`);
console.log(`raw skipped:  ${full.raw - lazy.raw} of ${full.raw} (lazy kept ${lazy.raw})`);
if (hydrated) {
  console.log(
    `hydrateFile:  ${hydrated.rel}\n              skipped at pull=${!hydrated.existedBefore}, on-demand fetch ok=${hydrated.ok}`,
  );
}
console.log("=".repeat(60));
Deno.exit(0);
