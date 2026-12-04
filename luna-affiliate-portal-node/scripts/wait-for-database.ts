import { storage, db } from '../dist/db.js';
const timeout = Number(process.env.DATABASE_WAIT_TIMEOUT || 120);
if (!Number.isInteger(timeout) || timeout < 1 || timeout > 600) throw new Error('Invalid DATABASE_WAIT_TIMEOUT.');
const deadline = setTimeout(() => { console.error('DynamoDB startup deadline reached.'); process.exit(1); }, timeout * 1000);
try {
  for (;;) {
    try { await storage.initialize(); break; }
    catch { console.log('Waiting for DynamoDB table initialization...'); await new Promise(resolve => setTimeout(resolve, 3000)); }
  }
  await db.health();
  console.log('DynamoDB table and connectivity verified.');
} finally { clearTimeout(deadline); await db.destroy(); }
