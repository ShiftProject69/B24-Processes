import test from 'node:test';
import assert from 'node:assert/strict';
import { createPacedClient } from '../pacedClient.js';

test('queued recovery requests remain spaced after an API error', async () => {
	const starts = [];
	const client = createPacedClient({
		DoRequest(method) {
			starts.push(performance.now());
			if (method === 'terminate') throw new Error('Rejected');
			return method;
		}
	});
	const results = await Promise.allSettled(['instances', 'terminate', 'start'].map(method => client.DoRequest(method, {})));
	assert.equal(results[0].value, 'instances');
	assert.equal(results[1].reason.message, 'Rejected');
	assert.equal(results[2].value, 'start');
	for (let i = 1; i < starts.length; i++) {
		// Allow one millisecond for dispatch from the limiter into the client.
		assert.ok(starts[i] - starts[i - 1] >= 549);
	}
});
