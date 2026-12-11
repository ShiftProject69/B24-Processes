import { loadBitrixConfig } from '../../shared/config.js';

loadBitrixConfig();
const secret = process.env.AS_DFC_WEBHOOK_SECRET;
if (!secret || secret === 'replace-with-pilot-secret') throw new Error('Задайте отдельный AS_DFC_WEBHOOK_SECRET.');
const base = 'https://b24-bridge.easy-shift.com/webhooks/as-dfc';
process.stdout.write(base + '?key=' + encodeURIComponent(secret) + '&id={=Document:ID}');
