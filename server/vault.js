// Cofre dos tokens de lojas (Shopee, Mercado Livre): cifra antes de gravar no banco. A chave sai da senha do
// App, que só existe na Vercel; trocar essa senha obriga a ligar a loja de novo.
import crypto from 'node:crypto';

const keyOf = secret => crypto.createHash('sha256').update(secret).digest();

export function seal(secret, value) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyOf(secret), iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), data].map(b => b.toString('base64')).join('.');
}

export function unseal(secret, text) {
  try {
    const [iv, tag, data] = String(text).split('.').map(p => Buffer.from(p, 'base64'));
    const decipher = crypto.createDecipheriv('aes-256-gcm', keyOf(secret), iv);
    decipher.setAuthTag(tag);
    return JSON.parse(Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8'));
  } catch {
    return null;
  }
}
