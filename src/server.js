import { config } from './config.js';
import { migrate, q } from './db.js';
import { createApp } from './app.js';
import { startWorker } from './worker.js';
import { createUser } from './auth.js';

await migrate();
if (config.adminPassword) {
  const found = await q('SELECT 1 FROM users WHERE email=$1', [config.adminEmail]);
  if (!found.length) await createUser({ role: 'admin', name: 'Admin', email: config.adminEmail, password: config.adminPassword });
}
// ROLE=api | worker | all (default) lets the same image scale the two separately.
const role = process.env.ROLE || 'all';
if (role !== 'api') startWorker();
if (role !== 'worker') createApp().listen(config.port, () => console.log(`Tomato Live on :${config.port} (${role})`));
