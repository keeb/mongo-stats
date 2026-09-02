/**
 * Extends @keeb/mongodb with a `datastore_stats` method that summarizes
 * the contents of one or more @keeb/mongodb-datastore repos sharing a
 * MongoDB database.
 *
 * Collections per repo, prefixed `t_<tenantId>_r_<namespace>_`:
 *   _paths   — { _id: relPath, hash, size, updatedAt, deletedAt }
 *   _blobs   — { _id: sha256, size, ...bytes } — bytes keyed by hash;
 *              duplicates collapse server-side
 *   _locks   — distributed lock docs
 *
 * relPath is rooted at one of the datastore subdirs: data, outputs,
 * workflow-runs, secrets, bundles, vault-bundles, driver-bundles,
 * report-bundles, audit, telemetry, logs, files, definitions-evaluated,
 * workflows-evaluated.
 */
import { z } from "npm:zod@4";
import { MongoClient } from "npm:mongodb@6.12.0";

interface RepoStats {
  tenantId: string;
  namespace: string;
  prefix: string;
  files: {
    active: number;
    deleted: number;
    activeBytes: number;
    bySubdir: Record<string, { count: number; bytes: number }>;
  };
  blobs: { count: number; bytes: number };
  locks: number;
  oldestActiveAt: string | null;
  newestActiveAt: string | null;
}

const SUFFIX_RE = /^t_(.+)_r_(.+?)_(paths|blobs)$/;

/**
 * Adds `datastore_stats` to the `@keeb/mongodb` model type: one server-side
 * aggregate per namespace producing active/deleted file counts, logical bytes
 * by datastore subdir, blob store size + count, and lock totals. Writes the
 * summary to the instance's `queryResults` resource under key `queryResults`.
 */
export const extension = {
  type: "@keeb/mongodb",
  methods: [{
    datastore_stats: {
      description:
        "Summarize @keeb/mongodb-datastore repos in the configured database: list every t_<tenant>_r_<namespace> prefix, count active/deleted files, sum logical bytes broken down by datastore subdir, and report blob storage + lock totals.",
      arguments: z.object({
        tenantId: z
          .string()
          .default("")
          .describe("Filter to a single tenantId (empty = all)"),
        namespace: z
          .string()
          .default("")
          .describe("Filter to a single namespace (empty = all)"),
      }),
      execute: async (
        args: { tenantId: string; namespace: string },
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
        const hostMatch = uri.match(/@([^/]+)/);
        const host = hostMatch ? hostMatch[1] : new URL(uri).host;
        context.logger.info("Connecting to MongoDB host: {host}", { host });

        const client = new MongoClient(uri, {
          serverSelectionTimeoutMS: 15000,
          connectTimeoutMS: 15000,
        });

        try {
          await client.connect();
          context.logger.info("Connected; scanning database {db}", {
            db: dbName,
          });
          const db = client.db(dbName);

          const collections = await db.listCollections().toArray();
          const collectionNames = new Set(collections.map((c) => c.name));
          const repos = new Map<
            string,
            { tenantId: string; namespace: string }
          >();
          for (const c of collections) {
            const m = c.name.match(SUFFIX_RE);
            if (!m) continue;
            const [, tenantId, namespace] = m;
            if (args.tenantId && tenantId !== args.tenantId) continue;
            if (args.namespace && namespace !== args.namespace) continue;
            repos.set(`${tenantId}::${namespace}`, { tenantId, namespace });
          }

          const stats: RepoStats[] = [];
          for (const { tenantId, namespace } of repos.values()) {
            const prefix = `t_${tenantId}_r_${namespace}`;
            context.logger.info("Aggregating {prefix}", { prefix });

            const hasPaths = collectionNames.has(`${prefix}_paths`);
            const hasBlobs = collectionNames.has(`${prefix}_blobs`);
            const hasLocks = collectionNames.has(`${prefix}_locks`);

            const bySubdir: Record<string, { count: number; bytes: number }> =
              {};
            let activeCount = 0;
            let activeBytes = 0;
            let deletedCount = 0;
            let oldest: Date | null = null;
            let newest: Date | null = null;

            if (hasPaths) {
              const rows = await db
                .collection(`${prefix}_paths`)
                .aggregate<{
                  _id: string | null;
                  count: number;
                  bytes: number;
                  deletedCount: number;
                  oldest: Date | null;
                  newest: Date | null;
                }>([
                  {
                    $project: {
                      subdir: {
                        $arrayElemAt: [{ $split: ["$_id", "/"] }, 0],
                      },
                      size: 1,
                      deletedAt: 1,
                      updatedAt: 1,
                    },
                  },
                  {
                    $group: {
                      _id: {
                        $cond: [
                          { $eq: ["$deletedAt", null] },
                          "$subdir",
                          null,
                        ],
                      },
                      count: { $sum: 1 },
                      bytes: {
                        $sum: {
                          $cond: [{ $eq: ["$deletedAt", null] }, "$size", 0],
                        },
                      },
                      deletedCount: {
                        $sum: {
                          $cond: [{ $ne: ["$deletedAt", null] }, 1, 0],
                        },
                      },
                      oldest: {
                        $min: {
                          $cond: [
                            { $eq: ["$deletedAt", null] },
                            "$updatedAt",
                            null,
                          ],
                        },
                      },
                      newest: {
                        $max: {
                          $cond: [
                            { $eq: ["$deletedAt", null] },
                            "$updatedAt",
                            null,
                          ],
                        },
                      },
                    },
                  },
                ])
                .toArray();

              for (const row of rows) {
                if (row._id === null) {
                  deletedCount += row.deletedCount;
                  continue;
                }
                const subdir = row._id || "(root)";
                bySubdir[subdir] = { count: row.count, bytes: row.bytes };
                activeCount += row.count;
                activeBytes += row.bytes;
                deletedCount += row.deletedCount;
                if (row.oldest && (!oldest || row.oldest < oldest)) {
                  oldest = row.oldest;
                }
                if (row.newest && (!newest || row.newest > newest)) {
                  newest = row.newest;
                }
              }
            }

            let blobCount = 0;
            let blobBytes = 0;
            if (hasBlobs) {
              const blobs = db.collection(`${prefix}_blobs`);
              // Blob docs carry the file payload inline, so summing `size`
              // unhinted is a full collection scan that drags every payload off
              // disk. An index on `size` lets the $group run as a covered index
              // scan — but ONLY when explicitly hinted; the planner will not
              // pick it for an unfiltered $group on its own. createIndex is
              // idempotent (a near-instant no-op once the index exists).
              context.logger.info("Ensuring size index on {prefix}_blobs", {
                prefix,
              });
              await blobs.createIndex({ size: 1 });
              const blobRows = await blobs
                .aggregate<{ count: number; bytes: number }>(
                  [
                    {
                      $group: {
                        _id: null,
                        count: { $sum: 1 },
                        bytes: { $sum: "$size" },
                      },
                    },
                  ],
                  { hint: { size: 1 } },
                )
                .toArray();
              blobCount = blobRows[0]?.count ?? 0;
              blobBytes = blobRows[0]?.bytes ?? 0;
            }

            const lockCount = hasLocks
              ? await db.collection(`${prefix}_locks`).estimatedDocumentCount()
              : 0;

            stats.push({
              tenantId,
              namespace,
              prefix,
              files: {
                active: activeCount,
                deleted: deletedCount,
                activeBytes,
                bySubdir,
              },
              blobs: { count: blobCount, bytes: blobBytes },
              locks: lockCount,
              oldestActiveAt: oldest ? oldest.toISOString() : null,
              newestActiveAt: newest ? newest.toISOString() : null,
            });
          }

          stats.sort((a, b) => b.files.activeBytes - a.files.activeBytes);

          const totals = stats.reduce(
            (acc, r) => {
              acc.activeFiles += r.files.active;
              acc.deletedFiles += r.files.deleted;
              acc.logicalBytes += r.files.activeBytes;
              acc.blobCount += r.blobs.count;
              acc.blobBytes += r.blobs.bytes;
              acc.locks += r.locks;
              return acc;
            },
            {
              activeFiles: 0,
              deletedFiles: 0,
              logicalBytes: 0,
              blobCount: 0,
              blobBytes: 0,
              locks: 0,
            },
          );

          const result = {
            database: dbName,
            host,
            repoCount: stats.length,
            totals,
            repos: stats,
            generatedAt: new Date().toISOString(),
          };

          const handle = await context.writeResource(
            "queryResults",
            "queryResults",
            result,
          );
          return { dataHandles: [handle] };
        } finally {
          await client.close();
          context.logger.info("Disconnected from MongoDB");
        }
      },
    },
  }],
};
