import { userDb, userPreferencesDb } from '@/modules/database/index.js';

import { createUserRouter } from './user.routes.js';
import { createUserService } from './user.service.js';

const userService = createUserService({
  users: {
    hasCompletedOnboarding: (userId) => userDb.hasCompletedOnboarding(userId),
  },
  preferences: {
    getPreferences: (userId) => userPreferencesDb.getPreferences(userId),
    savePreferences: (userId, updates) => userPreferencesDb.savePreferences(userId, updates),
  },
});

/** User router assembled for the authenticated server mount. */
export const userRoutes = createUserRouter(userService);
