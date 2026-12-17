import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import path from 'node:path';

import { fileSlot } from '@/modules/quota/accounts/private-files.js';
import type { RingFactory } from '@/modules/quota/accounts/keyring.js';

// The data key is local to this installation. Losing access must never
// reinitialize a nonempty vault or trigger a plaintext fallback.
function dataKey(dir: string, provider: string, ring: RingFactory, create: boolean) {
  const id = createHash('sha256').update(dir).digest('hex').slice(0, 32);
  const slot = ring('FRIDAY Quota Vault', id + '-' + provider);
  let material = slot.read();
  if (!material && create) {
    const key = randomBytes(32).toString('base64');
    slot.replace(null, key);
    material = slot.read();
    if (material !== key) throw new Error('STORE_UNAVAILABLE');
  }
  if (!material) throw new Error('STORE_UNAVAILABLE');
  const key = Buffer.from(material, 'base64');
  if (key.length !== 32) throw new Error('STORE_UNAVAILABLE');
  return key;
}

/** Authenticated provider-local ledger, atomic replace with original ciphertext as the CAS guard. */
export function openLedger<T>(dir: string, provider: string, ring: RingFactory, empty: T) {
  const slot = fileSlot(path.join(dir, provider + '.vault'), true);
  const before = slot.read();
  const context = Buffer.from('friday:quota:v1:' + provider);
  let data = empty;
  let key: Buffer | undefined;
  if (before !== null) {
    const raw = Buffer.from(before, 'base64');
    key = dataKey(dir, provider, ring, false);
    const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
    decipher.setAAD(context);
    decipher.setAuthTag(raw.subarray(12, 28));
    data = JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8'));
  }
  function prepare() {
    const nonce = randomBytes(12);
    key ??= dataKey(dir, provider, ring, before === null);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(context);
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(data)), cipher.final()]);
    const next = Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString('base64');
    return () => {
      if (!key?.equals(dataKey(dir, provider, ring, false))) throw new Error('STORE_UNAVAILABLE');
      slot.replace(before, next);
    };
  }
  return { data, prepare };
}
