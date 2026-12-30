import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { config } from './config.ts';

const key = createHash('sha256').update(`lantern-books:${config.secret}`).digest();
const legacyKey = createHash('sha256').update(`silobooks:${config.secret}`).digest();

/** AES-256-GCM encrypt a token for storage at rest. */
export function seal(plain: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return `v1.${iv.toString('base64url')}.${c.getAuthTag().toString('base64url')}.${enc.toString('base64url')}`;
}

export function open(sealed: string): string {
  const [v, iv, tag, data] = sealed.split('.');
  if (v !== 'v1' || !iv || !tag || !data) throw new Error('Bad sealed value');
  const ivBuf = Buffer.from(iv, 'base64url');
  const tagBuf = Buffer.from(tag, 'base64url');
  const dataBuf = Buffer.from(data, 'base64url');
  try {
    const d = createDecipheriv('aes-256-gcm', key, ivBuf);
    d.setAuthTag(tagBuf);
    return Buffer.concat([d.update(dataBuf), d.final()]).toString('utf8');
  } catch {
    const d = createDecipheriv('aes-256-gcm', legacyKey, ivBuf);
    d.setAuthTag(tagBuf);
    return Buffer.concat([d.update(dataBuf), d.final()]).toString('utf8');
  }
}

export function newId(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}
