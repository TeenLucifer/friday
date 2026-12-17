// Express router mounted at /api/assets by server/index.ts for uploading and
// serving chat attachments stored in the active ~/.friday/assets folder.
export { default as assetsRoutes } from './assets.routes.js';
export { resolveImageAssetFile } from './services/image-assets.service.js';
