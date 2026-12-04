import { app } from './app.js';
import { config } from './config.js';
import { db } from './db.js';

const server = app.listen(config.port, config.host, () => console.log(`Luna & Lux affiliate portal listening on port ${config.port}.`));
server.requestTimeout = 30_000;
server.headersTimeout = 15_000;
server.keepAliveTimeout = 5_000;
const stop = () => {
  const timer = setTimeout(() => process.exit(1), 25_000).unref();
  server.close(() => { void db.destroy().finally(() => { clearTimeout(timer); process.exit(0); }); });
};
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
