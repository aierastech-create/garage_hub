'use strict';

/**
 * Local runner for the reconcile logic (needs server env vars locally).
 * Prefer POST /api/payments/reconcile on the deployed server.
 *
 *   node scripts/reconcile-subscriptions.js [--apply] [--garage=<id>]
 */

require('dotenv').config();
const { reconcileGarages } = require('../lib/reconcile');

const apply = process.argv.includes('--apply');
const garageId = (process.argv.find((a) => a.startsWith('--garage=')) || '').split('=')[1];

(async () => {
    console.log(apply ? '*** APPLY MODE ***' : '(dry run — pass --apply to write)');
    let cursor;
    do {
        const { items, summary, nextCursor } = await reconcileGarages({
            apply, garageId, startAfter: cursor,
        });
        items
            .filter((r) => r.result !== 'ok')
            .forEach((r) => console.log(JSON.stringify(r)));
        console.log(summary);
        cursor = nextCursor;
    } while (cursor);
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
