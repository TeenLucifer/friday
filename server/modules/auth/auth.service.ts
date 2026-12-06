import { AppError } from '@/shared/utils.js';

type LocalUser = { id: number | bigint; username: string };
type SessionDependencies = {
  users: {
    getFirstUser(): LocalUser | undefined;
    createUser(username: string, unusedPasswordHash: string): LocalUser;
  };
  generateToken(user: LocalUser): string;
};

/** Opens this single-user installation directly, retaining the existing user's settings and ownership. */
export function createAuthService(dependencies: SessionDependencies) {
  return {
    getStatus() {
      const user = dependencies.users.getFirstUser() ?? dependencies.users.createUser('local-user', '');
      return {
        needsSetup: false,
        isAuthenticated: true,
        user: { id: Number(user.id), username: user.username },
        token: dependencies.generateToken(user),
      };
    },
    getCurrentUser(user: unknown) { return { user }; },
    refreshSession(user: unknown) {
      if (typeof user !== 'object' || user === null || !('id' in user) || !('username' in user)
        || (typeof user.id !== 'number' && typeof user.id !== 'bigint') || typeof user.username !== 'string') {
        throw new AppError('Local user is required', { code: 'AUTH_USER_REQUIRED', statusCode: 401 });
      }
      return { token: dependencies.generateToken(user as LocalUser) };
    },
  };
}
