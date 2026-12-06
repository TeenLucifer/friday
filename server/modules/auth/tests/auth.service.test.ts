import assert from 'node:assert/strict';
import test from 'node:test';

import { createAuthService } from '../auth.service.js';

test('opens the existing user without checking or replacing their password', () => {
  const service = createAuthService({
    users: {
      getFirstUser: () => ({ id: 7, username: 'existing-user' }),
      createUser: () => { throw new Error('existing data must be retained'); },
    },
    generateToken: user => { assert.equal(user.id, 7); return 'local-session'; },
  });
  assert.deepEqual(service.getStatus(), {
    needsSetup: false, isAuthenticated: true,
    user: { id: 7, username: 'existing-user' }, token: 'local-session',
  });
  assert.equal('login' in service, false);
  assert.equal('register' in service, false);
});
test('an empty installation gets a local identity without a setup form', () => {
  const service = createAuthService({
    users: {
      getFirstUser: () => undefined,
      createUser: (username, unusedPasswordHash) => {
        assert.equal(unusedPasswordHash, '');
        return { id: 1, username };
      },
    },
    generateToken: () => 'session',
  });
  assert.equal(service.getStatus().user.username, 'local-user');
});
test('internal session refresh retains the authenticated identity', () => {
  const service = createAuthService({
    users: { getFirstUser: () => undefined, createUser: () => ({ id: 1, username: 'local-user' }) },
    generateToken: user => { assert.equal(user.id, 7); return 'renewed'; },
  });
  assert.deepEqual(service.refreshSession({ id: 7, username: 'existing-user' }), { token: 'renewed' });
  assert.throws(() => service.refreshSession(null));
});
