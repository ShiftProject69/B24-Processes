import cron from 'node-cron';
import { TIMEZONE } from './sync.js';

export function scheduleSync(sync, scheduler = cron) {
	return scheduler.schedule('30 7,10,13,16 * * *', async () => {
		const report = await sync.run();
		console.log(JSON.stringify({ app: 'fakturownia-sync', ...report }));
	}, { timezone: TIMEZONE, noOverlap: true, name: 'fakturownia-sync' });
}
