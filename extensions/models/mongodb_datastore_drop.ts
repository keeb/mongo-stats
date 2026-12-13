/**
 * Adds `drop_namespace` to the `@keeb/mongodb` model type: drop every
 * collection of one retired @keeb/mongodb-datastore namespace
 * (`t_<tenantId>_r_<namespace>_*`: paths, blobs, locks and anything else under
 * the prefix). Blobs are per-namespace, so nothing shared is touched.
 *
 * Guards: dryRun defaults to true; `confirm` must repeat the namespace; and
 * the drop is refused while any path in the namespace was written within
 * `minIdleDays`, so a live repo can't be dropped by a typo.
 */
import { z } from "npm:zod@4";
import { MongoClient } from "npm:mongodb@7.10.0";

interface DropResult {
  tenantId: string;
  namespace: string;
  dryRun: boolean;
  collections: { name: string; documents: number }[];
  lastWriteAt: string | null;
  dropped: string[];
  generatedAt: string;
}

export const extension = {
  type: "@keeb/mongodb",
  methods: [{
    drop_namespace: {
      description:
        "Drop every collection of one retired @keeb/mongodb-datastore namespace (t_<tenant>_r_<namespace>_*). dryRun (default) lists what would go; a real drop needs confirm=<namespace> and no writes within minIdleDays.",
      arguments: z.object({
        tenantId: z.string().min(1).describe("Tenant owning the namespace"),
        namespace: z.string().min(1).describe("Namespace to drop"),
        confirm: z.string().default("").describe(
          "Must equal namespace for a real drop",
        ),
        minIdleDays: z.number().int().min(1).default(30).describe(
          "Refuse when any path was written more recently than this",
        ),
        dryRun: z.boolean().default(true),
      }),
      execute: async (
        args: {
          tenantId: string;
          namespace: string;
          confirm: string;
          minIdleDays: number;
          dryRun: boolean;
        },
        context: {
          globalArgs: { mongodbUri: string; database: string };
          logger: {
            info: (msg: string, fields?: Record<string, unknown>) => void;
            warn: (msg: string, fields?: Record<string, unknown>) => void;
          };
          writeResource: (
            specName: string,
            key: string,
            value: unknown,
          ) => Promise<unknown>;
        },
      ): Promise<{ dataHandles: unknown[] }> => {
        const { tenantId, namespace, dryRun } = args;
        if (!dryRun && args.confirm !== namespace) {
          throw new Error(
            `refusing to drop ${namespace}: pass confirm=${namespace} to confirm`,
          );
        }
        const prefix = `t_${tenantId}_r_${namespace}_`;
        const client = new MongoClient(context.globalArgs.mongodbUri, {
          serverSelectionTimeoutMS: 15000,
          connectTimeoutMS: 15000,
        });
        try {
          await client.connect();
          const db = client.db(context.globalArgs.database);
          const names = (await db.listCollections().toArray())
            .map((c) => c.name)
            .filter((n) => n.startsWith(prefix));
          if (names.length === 0) {
            throw new Error(`no collections with prefix ${prefix}`);
          }

          const collections = [];
          for (const name of names) {
            collections.push({
              name,
              documents: await db.collection(name).estimatedDocumentCount(),
            });
          }

          let lastWriteAt: string | null = null;
          if (names.includes(`${prefix}paths`)) {
            const newest = await db.collection(`${prefix}paths`)
              .find({}, { projection: { updatedAt: 1 } })
              .sort({ updatedAt: -1 })
              .limit(1)
              .toArray();
            const at = newest[0]?.updatedAt;
            lastWriteAt = at ? new Date(at).toISOString() : null;
          }
          const idleMs = args.minIdleDays * 86_400_000;
          const active = lastWriteAt !== null &&
            Date.now() - Date.parse(lastWriteAt) < idleMs;
          if (active && !dryRun) {
            throw new Error(
              `refusing to drop ${namespace}: last write ${lastWriteAt} is within ${args.minIdleDays} days`,
            );
          }

          const dropped: string[] = [];
          if (!dryRun) {
            for (const name of names) {
              context.logger.info("Dropping {name}", { name });
              await db.collection(name).drop();
              dropped.push(name);
            }
          } else if (active) {
            context.logger.warn(
              "{ns} was written at {at}; a real drop would be refused",
              { ns: namespace, at: lastWriteAt },
            );
          }

          const result: DropResult = {
            tenantId,
            namespace,
            dryRun,
            collections,
            lastWriteAt,
            dropped,
            generatedAt: new Date().toISOString(),
          };
          const handle = await context.writeResource(
            "queryResults",
            `drop-${tenantId}-${namespace}`,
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
