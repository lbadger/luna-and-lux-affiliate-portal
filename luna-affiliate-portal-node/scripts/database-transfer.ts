/** Portable DynamoDB snapshot. Stop every writer before export or restore. */
import { createHash } from 'node:crypto';
import { storage, db } from '../dist/db.js';
import { config } from '../dist/config.js';
const operation = process.argv[2];
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
try {
  if (operation === 'backup') {
    if (!process.argv.includes('--writers-stopped')) throw new Error('Stop web and worker before backup; use scripts/backup.sh.');
    const items = await storage.exportItems();
    process.stdout.write(JSON.stringify({ format: 'luna-dynamodb-v1', createdAt: new Date().toISOString(), source: {table:config.dynamodb.table,region:config.dynamodb.region}, itemCount:items.length, sha256:hash(items), items })+'\n');
  } else if (operation === 'restore') {
    if (!process.argv.includes('--confirm-empty') || !process.argv.includes('--writers-stopped')) throw new Error('Stop writers, verify an empty destination, then pass --confirm-empty --writers-stopped.');
    const chunks:Buffer[]=[];
    for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
    const snapshot=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if(snapshot.format!=='luna-dynamodb-v1'||!Array.isArray(snapshot.items)||snapshot.itemCount!==snapshot.items.length||snapshot.sha256!==hash(snapshot.items)) throw new Error('Snapshot format or checksum is invalid.');
    await storage.initialize();
    await storage.importItems(snapshot.items);
    const restored=await storage.exportItems();
    const normalized=(items:Record<string,any>[])=>items.sort((a,b)=>(a.pk+'\0'+a.sk).localeCompare(b.pk+'\0'+b.sk));
    // Item attribute order is not significant in DynamoDB; compare canonical JSON.
    const canonical=(v:any):any=>Array.isArray(v)?v.map(canonical):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical(v[k])])):v;
    if(hash(canonical(normalized(restored)))!==hash(canonical(normalized(snapshot.items)))) throw new Error('Restored data did not match. Keep writers stopped and inspect the destination.');
    console.error(`Restored and verified ${restored.length} items. Preserve the original encryption key.`);
  } else throw new Error('Use backup --writers-stopped or restore --confirm-empty --writers-stopped.');
} catch {
  console.error('DynamoDB transfer failed. Check destination, snapshot checksum and connectivity. A failed restore may leave a partial destination; keep writers stopped and retry into a new empty table.');
  process.exitCode=1;
} finally { await db.destroy(); }
