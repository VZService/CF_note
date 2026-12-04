import { createKvBlobStore } from "./kv-blob-store";
import type {
  BlobObjectAdapter,
  BlobStoreAdapter,
  DatabaseAdapter,
  StorageAdapter,
} from "./storage-contract";

// Compile-time guard: native Cloudflare R2ObjectBody must stay structurally compatible
// with BlobObjectAdapter (for example, adding a `blob?: Blob` field collides with
// R2ObjectBody.blob(): Promise<Blob> and breaks every R2 blob download at runtime).
type AssertAssignable<To, _From extends To> = true;
type _AssertCloudflareR2ObjectCompatible = AssertAssignable<
  Omit<BlobObjectAdapter, "range">,
  R2ObjectBody
>;

/** Native Worker bindings are mentioned only at this platform boundary. */
export type CloudflareStorageBindings = {
  DB: DatabaseAdapter;
  RESOURCES?: BlobStoreAdapter;
  RESOURCES_KV?: KVNamespace;
};

/**
 * Adapts native Cloudflare bindings to the storage surface consumed by the
 * application. No route or service should construct this shape directly.
 */
export const createCloudflareStorageAdapter = (
  bindings: CloudflareStorageBindings,
): StorageAdapter => {
  const resources = bindings.RESOURCES ?? (bindings.RESOURCES_KV
    ? createKvBlobStore(bindings.RESOURCES_KV)
    : undefined);
  if (!resources) {
    throw new Error("Neither RESOURCES nor RESOURCES_KV is bound.");
  }
  return {
    db: bindings.DB,
    resources,
    diagnostics: {
      database: "d1",
      resources: "r2",
      migrationTable: "d1_migrations",
    },
  };
};
