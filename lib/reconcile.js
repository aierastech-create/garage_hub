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

/**
 * Latest non-replaced purchase token per garage, from the `subscriptions`
 * collection. The garage's embedded summary often has no token (older
 * purchases), but every purchase record does.
 */
async function tokensFromRecords(garageIds) {
    const best = {};
    for (let i = 0; i < garageIds.length; i += 30) {
        const snap = await db
            .collection('subscriptions')
            .where('garageId', 'in', garageIds.slice(i, i + 30))
            .get();
        for (const doc of snap.docs) {
            const r = doc.data();
            if (!r.purchaseToken || r.status === 'replaced') continue;
            const at = toDate(r.createdAt || r.startDate)?.getTime() || 0;
            if (!best[r.garageId] || at > best[r.garageId].at) {
                best[r.garageId] = { token: r.purchaseToken, at, record: r };
            }
        }
    }
    return best;
}

async function reconcileOne(g, apply, fallback) {
    const d = g.data() || {};
    const sub = d.subscription || {};
    const fromRecord = !sub.purchaseToken && fallback ? fallback : null;
    const token = sub.purchaseToken || fromRecord?.token;
    if (!token) return { skipped: true };

    const name = d.garageName || d.name || '';
    const storedExpiry = toDate(sub.expiryDate ?? fromRecord?.record.expiryDate);
    const gp = await getSubscriptionState(token);
    const base = {
        garageId: g.id,
        name,
        storedStatus: sub.status || null,
        tokenSource: fromRecord ? 'subscriptions' : 'garage',
        storedExpiry: storedExpiry?.toISOString() || null,
    };

    if (gp.error) return { ...base, result: 'error', error: gp.error };

    const newStatus = gp.live ? 'active' : 'canceled';
    const expiryDiffers =
        !!gp.expiry && (!storedExpiry || Math.abs(gp.expiry - storedExpiry) > 60_000);
    // 'expired' and 'canceled' both mean "no access"; don't rewrite one as the other.
    const storedStatus = sub.status === 'expired' ? 'canceled' : sub.status;
    const needsFix =
        storedStatus !== newStatus ||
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
        ...(fromRecord ? { purchaseToken: token } : {}),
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

    const needFallback = docs
        .filter((g) => !g.data()?.subscription?.purchaseToken)
        .map((g) => g.id);
    const fallbacks = needFallback.length ? await tokensFromRecords(needFallback) : {};

    const items = [];
    let noToken = 0;
    for (let i = 0; i < docs.length; i += CONCURRENCY) {
        const chunk = await Promise.all(
            docs.slice(i, i + CONCURRENCY).map((g) =>
                reconcileOne(g, apply, fallbacks[g.id]).catch((e) => ({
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
