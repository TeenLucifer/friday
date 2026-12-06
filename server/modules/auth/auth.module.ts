import { userDb } from '@/modules/database/index.js';

import { authenticateToken, generateToken } from './auth.middleware.js';
import { createAuthRouter } from './auth.routes.js';
import { createAuthService } from './auth.service.js';

const service = createAuthService({
  users: {
    getFirstUser: () => userDb.getFirstUser(),
    createUser: (username, unusedPasswordHash) => userDb.createUser(username, unusedPasswordHash),
  },
  generateToken,
});

/** Local session endpoints used by the server entrypoint; no login or registration is required. */
export const authRoutes = createAuthRouter(service, authenticateToken);
