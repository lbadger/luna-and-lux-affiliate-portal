import { config } from './config.js';
import { Engine, type Database } from './store.js';
export const storage = new Engine({...config.dynamodb, test: config.nodeEnv === 'test'});
export const db = storage.database();
export async function migrate(database: Database = db) { await database.initialize(); }
