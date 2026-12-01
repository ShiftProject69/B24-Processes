import { setTimeout as sleep } from 'node:timers/promises';

const INTERVAL_MS = 550;

export function createPacedClient(client) {
	let ready = Promise.resolve();
	let nextStart = 0;

	return {
		PortalUrl: client.PortalUrl,
		DoRequest(method, payload) {
			const request = ready.then(async () => {
				let remaining;
				while ((remaining = nextStart - performance.now()) > 0) {
					await sleep(Math.ceil(remaining));
				}
				nextStart = performance.now() + INTERVAL_MS;
				return client.DoRequest(method, payload);
			});
			// A rejected request must not block later calls.
			ready = request.then(() => {}, () => {});
			return request;
		}
	};
}
