/** Create application secrets locally once. The local DynamoDB connection needs no AWS credentials. */
import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
const root = new URL('../', import.meta.url);
const template = await readFile(new URL('.env.example', root), 'utf8');
function replaceSetting(text: string, name: string, value: string) {
  const expression = new RegExp(`^${name}=.*$`, 'm');
  if (!expression.test(text)) throw new Error(`Missing ${name} in .env.example.`);
  return text.replace(expression, `${name}=${value}`);
}
let result = replaceSetting(template, 'SESSION_SECRET', randomBytes(48).toString('base64url'));
result = replaceSetting(result, 'DATA_ENCRYPTION_KEY', randomBytes(32).toString('base64'));
try { await writeFile(new URL('.env', root), result, { flag: 'wx', mode: 0o600 }); }
catch (error) {
  if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('.env already exists. Refusing to overwrite credentials or encryption keys.');
  throw error;
}
console.log('Created private .env with fresh application secrets. Review the DynamoDB connection and fill Shopify settings in your editor.');
console.log('Back up .env securely: the encryption key is required to restore payout details and MFA.');
