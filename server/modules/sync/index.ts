import { createSyncBlobStore, inferMimeFromPath, isValidSha256 } from '@/modules/sync/sync.blobs.js';
import { createSyncRepository } from '@/modules/sync/sync.db.js';
import { createSyncRouter } from '@/modules/sync/sync.routes.js';
import { createSyncService, type SyncServiceOptions } from '@/modules/sync/sync.service.js';

export {
  createSyncBlobStore,
  inferMimeFromPath,
  isValidSha256,
  MAX_SYNC_BLOB_BYTES,
  type BlobFetchPeer,
  type BlobPushRequestOptions,
  type SyncBlobStore,
  type SyncBlobStoreOptions,
} from '@/modules/sync/sync.blobs.js';
export {
  createSyncRepository,
  type ApplySyncOpsOptions,
  type ApplySyncOpsResult,
  type SyncRepository,
} from '@/modules/sync/sync.db.js';
export { createSyncRouter } from '@/modules/sync/sync.routes.js';
export {
  createSyncService,
  type SyncService,
  type SyncServiceOptions,
} from '@/modules/sync/sync.service.js';

/** Composition root factory used by server/index.ts to mount `/api/sync` and manage Local-First replication. */
export function createSyncModule(options: SyncServiceOptions) {
  const repository = options.repository ?? createSyncRepository();
  const blobStore = options.blobStore ?? createSyncBlobStore({ repository });
  const service = createSyncService({
    ...options,
    repository,
    blobStore,
  });
  const router = createSyncRouter(service);

  return {
    repository,
    blobStore,
    service,
    router,
  };
}
