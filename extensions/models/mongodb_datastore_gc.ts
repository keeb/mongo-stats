/**
 * Extends @keeb/mongodb with a `datastore_gc` method that garbage-collects
 * @keeb/mongodb-datastore namespaces without needing their writer repos.
 *
 * Per namespace it "reconstitutes" a janitor swamp repo (persistent under
 * ~/.swamp/gc-janitor/, deterministic repoId so the mirror survives runs),
 * then drives the proven sequence via the swamp CLI:
 *
 *   1. `swamp datastore sync --pull`  — cold pull on first run gives a
 *      complete mirror; later runs are cheap incremental pulls that keep it
 *      complete (tombstones prune, changed docs refresh).
 *   2. `swamp data gc -f`             — expired lifetimes + version retention.
 *      Retention policy rides with the data; no model defs needed.
 *   3. Sidecar flip: bulkInvalidated=true (forces the full-walk push; this is
 *      the documented markDirty-without-path signal) and lazyPullActive=false
 *      (a no-change full pull early-returns without clearing it upstream;
 *      safe here because the janitor mirror is complete by construction).
 *   4. `swamp datastore sync --push`  — full walk tombstones the gc'd paths.
 *      NOTE: filesPushed does NOT count tombstones, so success is verified by
 *      re-counting _paths in mongo, not by the CLI counter.
 *
 * The sweep tombstones every remote path absent from the local mirror (older
 * than the pull watermark), so a complete mirror is a hard precondition —
 * that is why step 1 always runs and why the janitor keeps its own mirror
 * instead of borrowing a writer repo's possibly-lazy cache.
 */
import { z } from "npm:zod@4";
import { MongoClient } from "npm:mongodb@6.12.0";

const SUFFIX_RE = /^t_(.+)_r_(.+?)_paths$/;

interface PathCounts {
  active: number;
  deleted: number;
  activeBytes: number;
}

interface NamespaceGcResult {
  tenantId: string;
  namespace: string;
  janitorRepo: string;
  coldPull: boolean;
  filesPulled: number | null;
  gc: {
    dataEntriesExpired: number;
    versionsDeleted: number;
    bytesReclaimed: number;
  } | null;
  before: PathCounts | null;
  after: PathCounts | null;
  tombstoned: number | null;
  error: string | null;
}

async function deterministicRepoId(seed: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`swamp-gc-janitor:${seed}`),
  );
  const hex = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${
    hex.slice(16, 20)
  }-${hex.slice(20, 32)}`;
}

function parseUri(mongodbUri: string): {
  host: string;
  username: string;
  password: string;
} {
  const m = mongodbUri.match(/^mongodb:\/\/(?:([^:@/]+):([^@/]+)@)?([^/?]+)/);
  if (!m) throw new Error("Cannot parse mongodbUri");
  return { username: m[1] ?? "", password: m[2] ?? "", host: m[3] };
}

async function runSwamp(
  cwd: string,
  env: Record<string, string>,
  args: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  const cmd = new Deno.Command("swamp", {
    args,
    cwd,
    env,
    stdout: "piped",
    stderr: "piped",
  });
  const out = await cmd.output();
  const dec = new TextDecoder();
  return {
    code: out.code,
    stdout: dec.decode(out.stdout),
    stderr: dec.decode(out.stderr),
  };
}

function parseJsonLoose(text: string): unknown | null {
  // CLI output ends with a pretty-printed JSON object, but may be preceded
  // by single-line auto-resolve event objects. Parse from each "{" that
  // starts a line, last candidate first.
  const starts: number[] = [];
  for (let i = text.indexOf("{"); i !== -1; i = text.indexOf("{", i + 1)) {
    if (i === 0 || text[i - 1] === "\n") starts.push(i);
  }
  for (const i of starts.reverse()) {
    try {
      return JSON.parse(text.slice(i));
    } catch {
      continue;
    }
  }
  return null;
}

async function pathCounts(
  db: ReturnType<MongoClient["db"]>,
  prefix: string,
): Promise<PathCounts> {
  const rows = await db
    .collection(`${prefix}_paths`)
    .aggregate<{ _id: boolean; count: number; bytes: number }>([
      {
        $group: {
          _id: { $eq: ["$deletedAt", null] },
          count: { $sum: 1 },
          bytes: {
            $sum: { $cond: [{ $eq: ["$deletedAt", null] }, "$size", 0] },
          },
        },
      },
    ])
    .toArray();
  const out: PathCounts = { active: 0, deleted: 0, activeBytes: 0 };
  for (const r of rows) {
    if (r._id) {
      out.active = r.count;
      out.activeBytes = r.bytes;
    } else out.deleted = r.count;
  }
  return out;
}

/**
 * Adds `datastore_gc` to the `@keeb/mongodb` model type: reconstitutes a
 * janitor mirror per namespace, runs `swamp data gc`, then sweep-pushes so the
 * collected paths are tombstoned remotely. Writes the per-namespace before /
 * after counts to the instance's `queryResults` resource under key `gcResults`.
 * Pass `dryRun` to pull and report without deleting or pushing.
 */
export const extension = {
  type: "@keeb/mongodb",
  methods: [{
    datastore_gc: {
      description:
        "Garbage-collect @keeb/mongodb-datastore namespaces from a reconstituted janitor repo: full-mirror pull, swamp data gc, then a full-walk push that tombstones the collected paths remotely. dryRun reports what gc would delete without mutating anything. Verifies by re-counting _paths, not by sync counters.",
      arguments: z.object({
        tenantId: z
          .string()
          .default("")
          .describe("Filter to a single tenantId (empty = all)"),
        namespace: z
          .string()
          .default("")
          .describe("Filter to a single namespace (empty = all)"),
        dryRun: z
          .boolean()
          .default(false)
          .describe("Pull + gc --dry-run only; no deletion, no push"),
      }),
      execute: async (
        args: { tenantId: string; namespace: string; dryRun: boolean },
        context: {
          globalArgs: { mongodbUri: string; database: string };
          logger: {
            info: (msg: string, fields?: Record<string, unknown>) => void;
          };
          writeResource: (
            specName: string,
            key: string,
            value: unknown,
          ) => Promise<unknown>;
        },
      ): Promise<{ dataHandles: unknown[] }> => {
        const uri = context.globalArgs.mongodbUri;
        const dbName = context.globalArgs.database;
        const { host, username, password } = parseUri(uri);
        const home = Deno.env.get("HOME");
        if (!home) {
          throw new Error("HOME is not set; cannot locate janitor root");
        }
        const janitorRoot = `${home}/.swamp/gc-janitor`;
        const childEnv = {
          ...Deno.env.toObject(),
          MONGO_PASSWORD: password,
          // Covers the implicit push that write commands (data gc) trigger;
          // the explicit --timeout flag only reaches `datastore sync` itself.
          SWAMP_DATASTORE_SYNC_TIMEOUT_MS: "5400000",
        };

        const client = new MongoClient(uri, {
          serverSelectionTimeoutMS: 15000,
          connectTimeoutMS: 15000,
        });
        const results: NamespaceGcResult[] = [];
        try {
          await client.connect();
          const db = client.db(dbName);
          const collections = await db.listCollections().toArray();
          const targets: { tenantId: string; namespace: string }[] = [];
          for (const c of collections) {
            const m = c.name.match(SUFFIX_RE);
            if (!m) continue;
            const [, tenantId, namespace] = m;
            if (args.tenantId && tenantId !== args.tenantId) continue;
            if (args.namespace && namespace !== args.namespace) continue;
            targets.push({ tenantId, namespace });
          }
          context.logger.info("GC targets: {n} namespace(s)", {
            n: targets.length,
          });

          // Sequential fan-out: one datastore lock at a time, one mirror at
          // a time — parallel pulls would contend on the same disk anyway.
          for (const { tenantId, namespace } of targets) {
            const prefix = `t_${tenantId}_r_${namespace}`;
            const repoDir = `${janitorRoot}/${tenantId}__${namespace}`;
            const res: NamespaceGcResult = {
              tenantId,
              namespace,
              janitorRepo: repoDir,
              coldPull: false,
              filesPulled: null,
              gc: null,
              before: null,
              after: null,
              tombstoned: null,
              error: null,
            };
            results.push(res);
            try {
              res.before = await pathCounts(db, prefix);

              const repoId = await deterministicRepoId(
                `${tenantId}/${namespace}`,
              );
              await Deno.mkdir(repoDir, { recursive: true });
              await Deno.writeTextFile(
                `${repoDir}/.swamp.yaml`,
                [
                  "swampVersion: 20260206.200442.0",
                  `initializedAt: '2026-07-18T00:00:00.000Z'`,
                  `repoId: ${repoId}`,
                  "tool: none",
                  "gitignoreManaged: false",
                  "trustMemberCollectives: true",
                  "datastore:",
                  "  type: '@keeb/mongodb-datastore'",
                  "  config:",
                  `    uri: 'mongodb://${host}/?replicaSet=rs0&authSource=admin&directConnection=true'`,
                  `    username: ${username}`,
                  "    passwordEnv: MONGO_PASSWORD",
                  `    database: ${dbName}`,
                  `    tenantId: ${tenantId}`,
                  `    namespace: ${namespace}`,
                  "",
                ].join("\n"),
              );

              const sidecarPath =
                `${home}/.swamp/repos/${repoId}/.datastore-sync-state.json`;
              res.coldPull = !(await Deno.stat(sidecarPath).then(
                () => true,
                () => false,
              ));

              context.logger.info(
                "[{ns}] pull ({mode})",
                { ns: namespace, mode: res.coldPull ? "cold" : "incremental" },
              );
              const pull = await runSwamp(repoDir, childEnv, [
                "datastore",
                "sync",
                "--pull",
                "--timeout",
                "21600",
                "--json",
              ]);
              if (pull.code !== 0) {
                throw new Error(`pull failed: ${pull.stderr.slice(-500)}`);
              }
              const pullJson = parseJsonLoose(pull.stdout) as
                | { filesPulled?: number }
                | null;
              res.filesPulled = pullJson?.filesPulled ?? null;

              context.logger.info("[{ns}] gc{dry}", {
                ns: namespace,
                dry: args.dryRun ? " (dry-run)" : "",
              });
              const gcArgs = args.dryRun
                ? ["data", "gc", "--dry-run", "--json"]
                : ["data", "gc", "-f", "--json"];
              const gc = await runSwamp(repoDir, childEnv, gcArgs);
              if (gc.code !== 0) {
                throw new Error(`gc failed: ${gc.stderr.slice(-500)}`);
              }
              const gcJson = parseJsonLoose(gc.stdout) as {
                dataEntriesExpired?: number;
                versionsDeleted?: number;
                bytesReclaimed?: number;
              } | null;
              res.gc = {
                dataEntriesExpired: gcJson?.dataEntriesExpired ?? 0,
                versionsDeleted: gcJson?.versionsDeleted ?? 0,
                bytesReclaimed: gcJson?.bytesReclaimed ?? 0,
              };

              if (!args.dryRun) {
                const sidecar = JSON.parse(
                  await Deno.readTextFile(sidecarPath),
                );
                sidecar.bulkInvalidated = true;
                sidecar.lazyPullActive = false;
                await Deno.writeTextFile(
                  sidecarPath,
                  JSON.stringify(sidecar),
                );

                context.logger.info("[{ns}] sweep push", { ns: namespace });
                const push = await runSwamp(repoDir, childEnv, [
                  "datastore",
                  "sync",
                  "--push",
                  "--timeout",
                  "5400",
                  "--json",
                ]);
                if (push.code !== 0) {
                  throw new Error(`push failed: ${push.stderr.slice(-500)}`);
                }

                res.after = await pathCounts(db, prefix);
                res.tombstoned = res.after.deleted - res.before.deleted;
                context.logger.info(
                  "[{ns}] done: {v} versions gc'd, {t} paths tombstoned",
                  {
                    ns: namespace,
                    v: res.gc.versionsDeleted,
                    t: res.tombstoned,
                  },
                );
              }
            } catch (err) {
              res.error = err instanceof Error ? err.message : String(err);
              context.logger.info("[{ns}] FAILED: {err}", {
                ns: namespace,
                err: res.error,
              });
            }
          }

          const result = {
            database: dbName,
            host,
            dryRun: args.dryRun,
            namespaces: results,
            totals: {
              versionsDeleted: results.reduce(
                (a, r) => a + (r.gc?.versionsDeleted ?? 0),
                0,
              ),
              bytesReclaimed: results.reduce(
                (a, r) => a + (r.gc?.bytesReclaimed ?? 0),
                0,
              ),
              tombstoned: results.reduce(
                (a, r) => a + (r.tombstoned ?? 0),
                0,
              ),
              errors: results.filter((r) => r.error !== null).length,
            },
            generatedAt: new Date().toISOString(),
          };
          const handle = await context.writeResource(
            "queryResults",
            "gcResults",
            result,
          );
          return { dataHandles: [handle] };
        } finally {
          await client.close();
        }
      },
    },
  }],
};
