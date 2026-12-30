// Express router mounted at /api/assets by server/index.ts for uploading and
// serving chat attachments stored in the active ~/.friday/assets folder.
export { default as assetsRoutes } from './assets.routes.js';
export { resolveImageAssetFile } from './services/image-assets.service.js';
export {
  clearFileGrantsForTests,
  DEFAULT_FILE_GRANT_TTL_MS,
  FILE_OUTSIDE_ALLOWED_ROOTS_CODE,
  issueFileGrant,
  MAX_FILE_GRANT_TTL_MS,
  revokeFileGrant,
  verifyFileGrant,
  type IssuedFileGrant,
  type IssueFileGrantOptions,
  type VerifyFileGrantOptions,
  type VerifyFileGrantResult,
} from './services/file-grant.service.js';
