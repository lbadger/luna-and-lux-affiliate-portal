import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { config } from './config.js';

export function randomToken() { return randomBytes(32).toString('base64url'); }
export function fingerprint(value: string) { return createHash('sha256').update(value).digest('hex'); }
export function encrypt(value: unknown): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(config.encryptionKey, 'base64'), iv);
  cipher.setAAD(Buffer.from('luna-lux-affiliate-v2'));
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), encrypted.toString('base64url')].join('.');
}
export function decrypt<T = Record<string, any>>(value: string | null | undefined): T {
  if (!value) return {} as T;
  const parts = value.split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') throw new Error('Encrypted data could not be read.');
  try {
    const decipher = createDecipheriv('aes-256-gcm', Buffer.from(config.encryptionKey, 'base64'), Buffer.from(parts[1], 'base64url'));
    decipher.setAAD(Buffer.from('luna-lux-affiliate-v2'));
    decipher.setAuthTag(Buffer.from(parts[2], 'base64url'));
    return JSON.parse(Buffer.concat([decipher.update(Buffer.from(parts[3], 'base64url')), decipher.final()]).toString('utf8')) as T;
  } catch { throw new Error('Encrypted data could not be read. Check the retained encryption key.'); }
}
