import { createApp } from './app.js';

const app = createApp();
const port = await app.listen();
console.log(`Voice Rescue backend on http://localhost:${port}  (DEMO: no real 112 call or SMS is ever made)`);

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, async () => { await app.close(); process.exit(0); });
