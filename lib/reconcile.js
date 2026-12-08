'use strict';

/**
 * Re-verify garages' Play purchase tokens against Google and (optionally)
 * sync Firestore. Shared by POST /api/payments/reconcile and
 * scripts/reconcile-subscriptions.js.
 */

const { db } = require('./firebase');
const { getSubscriptionState } = require('./googlePlay').default;

const CONCURRENCY = 8;

function toDate(v) {
    if (!v) return null;
    return v.toDate ? v.toDate() : new Date(v);
}

async function reconcileOne(g, apply) {
    const d = g.data() || {};
    const sub = d.subscription;
    const token = sub?.purchaseToken;
    if (!token) return { skipped: true };

    const name = d.garageName || d.name || '';
    const storedExpiry = toDate(sub.expiryDate);
    const gp = await getSubscriptionState(token);
    const base = {
        garageId: g.id,
        name,
        storedStatus: sub.status || null,
        storedExpiry: storedExpiry?.toISOString() || null,
    };

    if (gp.error) return { ...base, result: 'error', error: gp.error };

    const newStatus = gp.live ? 'active' : 'canceled';
    const expiryDiffers =
        !!gp.expiry && (!storedExpiry || Math.abs(gp.expiry - storedExpiry) > 60_000);
    const needsFix =
        sub.status !== newStatus ||
        expiryDiffers ||
        (sub.autoRenew === true) !== gp.autoRenew;

    const out = {
        ...base,
        googleState: gp.state,
        googleExpiry: gp.expiry?.toISOString() || null,
        newStatus,
        autoRenew: gp.autoRenew,
        result: needsFix ? (apply ? 'fixed' : 'needs_fix') : 'ok',
    };
    if (!needsFix || !apply) return out;

    const patch = {
        status: newStatus,
        autoRenew: gp.autoRenew,
        ...(gp.expiry ? { expiryDate: gp.expiry } : {}),
    };
    const batch = db.batch();
    batch.update(
        g.ref,
        Object.fromEntries(Object.entries(patch).map(([k, v]) => [`subscription.${k}`, v]))
    );
    const subs = await db.collection('subscriptions').where('purchaseToken', '==', token).get();
    subs.docs
        .filter((s) => s.data().status !== 'replaced')
        .forEach((s) =>
            batch.update(s.ref, {
                ...patch,
                subscriptionState: gp.state,
                ...(gp.basePlanId ? { basePlanId: gp.basePlanId } : {}),
                updatedAt: new Date(),
            })
        );
    await batch.commit();
    return out;
}

/**
 * Process one page of garages (ordered by document id).
 * @returns {{ items, summary, nextCursor }}  nextCursor is null when done.
 */
async function reconcileGarages({ apply = false, garageId, limit = 100, startAfter } = {}) {
    let docs;
    if (garageId) {
        const one = await db.collection('garages').doc(garageId).get();
        docs = one.exists ? [one] : [];
    } else {
        let q = db.collection('garages').orderBy('__name__').limit(limit);
        if (startAfter) q = q.startAfter(startAfter);
        docs = (await q.get()).docs;
    }

    const items = [];
    let noToken = 0;
    for (let i = 0; i < docs.length; i += CONCURRENCY) {
        const chunk = await Promise.all(
            docs.slice(i, i + CONCURRENCY).map((g) =>
                reconcileOne(g, apply).catch((e) => ({
                    garageId: g.id,
                    result: 'error',
                    error: e.message,
                }))
            )
        );
        for (const r of chunk) (r.skipped ? noToken++ : items.push(r));
    }

    const count = (k) => items.filter((r) => r.result === k).length;
    return {
        items,
        summary: {
            scanned: docs.length,
            noToken,
            ok: count('ok'),
            needsFix: count('needs_fix'),
            fixed: count('fixed'),
            errors: count('error'),
        },
        nextCursor: !garageId && docs.length === limit ? docs[docs.length - 1].id : null,
    };
}

module.exports = { reconcileGarages };
