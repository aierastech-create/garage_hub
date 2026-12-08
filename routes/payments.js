'use strict';

const express = require('express');
const router = express.Router();
const { db } = require('../lib/firebase');
const { resolveTier } = require('../lib/tiers');
const crypto = require('crypto');
const { reconcileGarages } = require('../lib/reconcile');
const {
    verifySubscriptionPurchase,
    acknowledgeSubscriptionPurchase,
} = require('../lib/googlePlay').default;

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/payments/verify
// ─────────────────────────────────────────────────────────────────────────────
/**
 * Body: {
 *   purchaseId, purchaseToken, productId, serverVerificationData,
 *   source, garageId, planId, planName, price
 * }
 *
 * Verifies a Google Play subscription (subscriptionsv2) and activates it.
 * basePlanId and expiryDate are extracted directly from Google's response.
 */
router.post('/verify', async (req, res) => {
    try {
        const {
            purchaseId,
            purchaseToken,
            productId,
            source,
            garageId,
            planId,
            planName,
            price,
            duration,
            basePlanId,
        } = req.body;

        // ── Basic input validation ────────────────────────────────────────────
        if (!garageId) {
            return res.status(400).json({ error: 'garageId is required.' });
        }
        if (!purchaseToken) {
            return res.status(400).json({ error: 'purchaseToken is required.' });
        }

        // ── Google Play verification (subscriptionsv2) ────────────────────────
        // The Flutter in_app_purchase plugin reports 'google_play' on Android;
        // older builds/tools may send 'play_store'. Both are Play purchases.
        const isPlayPurchase = source === 'google_play' || source === 'play_store';
        let googleData = null;
        if (isPlayPurchase) {
            // verifySubscriptionPurchase now only needs the token.
            // It returns { subscriptionId, basePlanId, expiryDate, active, autoRenew, acknowledgementState }
            googleData = await verifySubscriptionPurchase(purchaseToken);
            // Throws if the token is invalid, inactive, or expired.
        }

        // ── Resolve subscription metadata ─────────────────────────────────────
        // For play_store, trust Google's data. For other sources, use what was sent.
        const subscriptionId = googleData?.subscriptionId || productId || '';
        const resolvedBasePlanId = googleData?.basePlanId || basePlanId || '';
        const offerId = googleData?.offerId || null;
        // The tier comes from the verified product, never from the request.
        const tier = await resolveTier(subscriptionId);

        let expiryDate = null;
        if (googleData?.expiryDate) {
            expiryDate = new Date(googleData.expiryDate);
        } else {
            const d = new Date();
            const dur = (duration || '').toLowerCase();
            if (dur.includes('month')) {
                d.setMonth(d.getMonth() + 1);
                expiryDate = d;
            } else if (dur.includes('quarter')) {
                d.setMonth(d.getMonth() + 3);
                expiryDate = d;
            } else if (dur.includes('year')) {
                d.setFullYear(d.getFullYear() + 1);
                expiryDate = d;
            } else if (dur.includes('lifetime')) {
                d.setFullYear(d.getFullYear() + 100);
                expiryDate = d;
            } else {
                // Default fallback: 1 month
                d.setMonth(d.getMonth() + 1);
                expiryDate = d;
            }
        }

        const resolvedAutoRenew = googleData?.autoRenew ?? (req.body.autoRenew !== undefined ? !!req.body.autoRenew : true);
        const subscriptionState = googleData?.subscriptionState || '';
        const acknowledgementState = googleData?.acknowledgementState || '';
        const isInTrial = googleData?.isInTrial ?? false;
        const trialEndDate = googleData?.trialEndDate
            ? new Date(googleData.trialEndDate)
            : null;

        // ── Persist subscription ──────────────────────────────────────────────
        const now = new Date();

        const subData = {
            garageId,
            planId: planId || subscriptionId,
            planName: planName || '',
            price: price || 0,
            subscriptionId,
            tier,
            basePlanId: resolvedBasePlanId,
            offerId,
            purchaseId: purchaseId || '',
            purchaseToken: purchaseToken || '',
            productId: productId || subscriptionId,
            source: source || 'unknown',
            startDate: now,
            expiryDate,
            autoRenew: resolvedAutoRenew,
            subscriptionState,
            acknowledgementState,
            isInTrial,
            trialEndDate,
            status: 'active',
            createdAt: now,
        };

        const subRef = await db.collection('subscriptions').add(subData);

        // Upgrade / downgrade: Google replaced the old purchase with this one.
        // Retire the old record so its later RTDN events are ignored.
        if (googleData?.linkedPurchaseToken) {
            const oldSnap = await db
                .collection('subscriptions')
                .where('purchaseToken', '==', googleData.linkedPurchaseToken)
                .get();
            const batch = db.batch();
            oldSnap.docs.forEach((doc) =>
                batch.update(doc.ref, { status: 'replaced', replacedBy: subRef.id, updatedAt: now })
            );
            if (!oldSnap.empty) await batch.commit();
        }

        // Update the garage's embedded subscription summary
        await db.collection('garages').doc(garageId).update({
            subscription: {
                planId: planId || subscriptionId,
                planName: planName || '',
                subscriptionId,
                tier,
                purchaseToken,
                basePlanId: resolvedBasePlanId,
                offerId,
                startDate: now,
                expiryDate,
                autoRenew: resolvedAutoRenew,
                isInTrial,
                trialEndDate,
                status: 'active',
            },
        });

        // ── Acknowledge so Google doesn't auto-refund after 3 days ───────────
        if (isPlayPurchase) {
            if (acknowledgementState !== 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED') {
                await acknowledgeSubscriptionPurchase(subscriptionId, purchaseToken);
            }
        }

        return res.json({
            success: true,
            subscriptionId: subRef.id,
            basePlanId: resolvedBasePlanId,
            offerId,
            expiryDate: expiryDate?.toISOString() || null,
            isInTrial,
            trialEndDate: trialEndDate?.toISOString() || null,
            message: isInTrial
                ? 'Free trial activated! Enjoy 7 days on us.'
                : 'Subscription verified and activated successfully.',
        });
    } catch (err) {
        console.error('[verify]', err);
        const msg =
            err.message?.includes('invalid') || err.message?.includes('expired') ||
                err.message?.includes('not active') || err.message?.includes('No subscription')
                ? err.message
                : err.message || 'Verification failed.';
        return res.status(400).json({ error: msg });
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/payments/subscription/:garageId
// ─────────────────────────────────────────────────────────────────────────────
/**
 * Returns the active subscription for a garage.
 */
router.get('/subscription/:garageId', async (req, res) => {
    try {
        const { garageId } = req.params;
        const snap = await db
            .collection('subscriptions')
            .where('garageId', '==', garageId)
            .where('status', '==', 'active')
            .orderBy('createdAt', 'desc')
            .limit(1)
            .get();

        if (snap.empty) {
            return res.json({ active: false, subscription: null });
        }

        const doc = snap.docs[0];
        const data = doc.data();

        // Resolve expiryDate from either the new field or the legacy endDate
        const expiryRaw = data.expiryDate ?? data.endDate;
        const expiryDate = expiryRaw?.toDate ? expiryRaw.toDate() : new Date(expiryRaw);
        const isExpired = expiryDate < new Date();

        if (isExpired) {
            await doc.ref.update({ status: 'expired' });
            return res.json({ active: false, subscription: null });
        }

        return res.json({
            active: true,
            subscription: {
                id: doc.id,
                ...data,
                startDate: data.startDate?.toDate?.() || data.startDate,
                expiryDate,
                // expose basePlanId so the app knows monthly vs yearly
                basePlanId: data.basePlanId || '',
                subscriptionId: data.subscriptionId || '',
                autoRenew: data.autoRenew ?? false,
            },
        });
    } catch (err) {
        console.error('[subscription]', err);
        return res.status(500).json({ error: err.message || 'Failed to fetch subscription.' });
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/payments/rtdn-webhook
// ─────────────────────────────────────────────────────────────────────────────
/**
 * Receives Real-Time Developer Notifications (RTDN) from Google Pub/Sub.
 *
 * Set up:
 *  1. Create a Pub/Sub topic in Google Cloud Console.
 *  2. In Play Console → Monetization → Real-Time Dev Notifications, set the topic.
 *  3. Create a push subscription pointing to:
 *     https://<your-backend-domain>/api/payments/rtdn-webhook?token=<RTDN_WEBHOOK_SECRET>
 *
 * When RTDN_WEBHOOK_SECRET is set, requests without the matching ?token= are
 * rejected, so only our Pub/Sub subscription can call this endpoint.
 *
 * Ref: https://developer.android.com/google/play/billing/rtdn-reference
 */
router.post('/rtdn-webhook', async (req, res) => {
    const secret = process.env.RTDN_WEBHOOK_SECRET;
    if (secret && req.query.token !== secret) {
        console.warn('[rtdn-webhook] Rejected request with missing/invalid token');
        return res.sendStatus(403);
    }

    // Process before responding: on Vercel the function is frozen as soon as
    // the response is sent, so work done after res.send() never finishes.
    // Pub/Sub re-delivers on non-2xx, so failures here get retried.
    try {
        const body = req.body;

        // Pub/Sub wraps the payload in { message: { data: '<base64>' } }
        const b64 = body?.message?.data;
        if (!b64) {
            console.warn('[rtdn-webhook] No message.data in payload');
            return res.sendStatus(200);
        }

        let notification;
        try {
            const json = Buffer.from(b64, 'base64').toString('utf8');
            notification = JSON.parse(json);
        } catch {
            console.warn('[rtdn-webhook] Failed to decode Pub/Sub message');
            return res.sendStatus(200);
        }

        const subNotification = notification?.subscriptionNotification;
        if (!subNotification) {
            // Test notification or another type (one-time products, voided
            // purchases...). Log it so delivery from Play can be confirmed.
            console.log(
                '[rtdn-webhook] non-subscription notification:',
                Object.keys(notification || {}).filter((k) => k !== 'packageName' && k !== 'eventTimeMillis').join(',') || 'empty'
            );
            return res.sendStatus(200);
        }

        const { notificationType, purchaseToken } = subNotification;

        console.log(`[rtdn-webhook] type=${notificationType} package=${notification.packageName}`);

        // Notification type reference:
        // 1  SUBSCRIPTION_RECOVERED        – recovered from account hold
        // 2  SUBSCRIPTION_RENEWED          – renewed
        // 3  SUBSCRIPTION_CANCELED         – voluntarily canceled
        // 4  SUBSCRIPTION_PURCHASED        – new purchase (handled via /verify)
        // 5  SUBSCRIPTION_ON_HOLD          – entered account hold
        // 6  SUBSCRIPTION_IN_GRACE_PERIOD  – in grace period
        // 7  SUBSCRIPTION_RESTARTED        – restarted from canceled state
        // 12 SUBSCRIPTION_EXPIRED          – fully expired
        // 13 SUBSCRIPTION_REVOKED          – revoked immediately

        switch (notificationType) {
            case 1: // RECOVERED
            case 2: // RENEWED
            case 6: // GRACE_PERIOD (user keeps access while Google retries payment)
            case 7: // RESTARTED
                await _handleRenewal(purchaseToken);
                break;

            case 3: // CANCELED – auto-renew turned off; access lasts until expiry
                await _handleAutoRenewOff(purchaseToken);
                break;

            case 5:  // ON_HOLD
            case 12: // EXPIRED
            case 13: // REVOKED
                await _handleCancellation(purchaseToken);
                break;

            default:
                console.log(`[rtdn-webhook] Unhandled notificationType: ${notificationType}`);
        }
        return res.sendStatus(200);
    } catch (err) {
        console.error('[rtdn-webhook] Error processing notification:', err);
        return res.sendStatus(500);
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/payments/reconcile
// ─────────────────────────────────────────────────────────────────────────────
/**
 * Admin-only. Re-verifies garages' Play purchase tokens against Google and
 * reports (or, with apply=true, fixes) mismatches in Firestore.
 *
 * Auth: header  Authorization: Bearer <ADMIN_RECONCILE_SECRET>
 *       (route is disabled when the env var is not set)
 *
 * Body/query: apply (bool, default false), garageId, limit (<=200, default 100),
 *             startAfter (garage id; use nextCursor from the previous page)
 */
router.post('/reconcile', async (req, res) => {
    const secret = process.env.ADMIN_RECONCILE_SECRET;
    const given = (req.get('authorization') || '').replace(/^Bearer\s+/i, '');
    const a = Buffer.from(given);
    const b = Buffer.from(secret || '');
    if (!secret || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        return res.sendStatus(403);
    }

    const opts = { ...req.query, ...(req.body || {}) };
    try {
        const result = await reconcileGarages({
            apply: opts.apply === true || opts.apply === 'true',
            garageId: opts.garageId || undefined,
            limit: Math.min(parseInt(opts.limit, 10) || 100, 200),
            startAfter: opts.startAfter || undefined,
        });
        return res.json(result);
    } catch (err) {
        console.error('[reconcile]', err);
        return res.status(500).json({ error: err.message });
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/payments/sync/:garageId
// ─────────────────────────────────────────────────────────────────────────────
/**
 * Self-heal for one garage: re-checks its stored Play token with Google and
 * syncs Firestore. The app calls this on launch, so a missed webhook is fixed
 * the next time the owner opens the app. Safe without auth: it takes no
 * purchase data from the caller, only reads Google's answer for tokens we
 * already hold.
 */
const _lastSync = new Map(); // garageId -> ms, best-effort throttle per instance
router.post('/sync/:garageId', async (req, res) => {
    const { garageId } = req.params;
    const last = _lastSync.get(garageId) || 0;
    if (Date.now() - last < 60_000) return res.json({ throttled: true });
    _lastSync.set(garageId, Date.now());
    try {
        const { items } = await reconcileGarages({ apply: true, garageId });
        return res.json({ result: items[0]?.result || 'no_token' });
    } catch (err) {
        console.error('[sync]', err);
        return res.status(500).json({ error: 'Sync failed.' });
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/payments/cron-reconcile  (Vercel Cron, see vercel.json)
// ─────────────────────────────────────────────────────────────────────────────
/**
 * Daily safety net: re-verifies every garage with Google and fixes drift.
 * Vercel sends  Authorization: Bearer <CRON_SECRET>  – set CRON_SECRET in the
 * project's environment variables (route is disabled when it is unset).
 */
router.get('/cron-reconcile', async (req, res) => {
    const secret = process.env.CRON_SECRET;
    const given = (req.get('authorization') || '').replace(/^Bearer\s+/i, '');
    const a = Buffer.from(given);
    const b = Buffer.from(secret || '');
    if (!secret || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        return res.sendStatus(403);
    }
    try {
        const total = { scanned: 0, noToken: 0, ok: 0, needsFix: 0, fixed: 0, errors: 0 };
        let cursor;
        do {
            const { summary, items, nextCursor } = await reconcileGarages({
                apply: true,
                limit: 100,
                startAfter: cursor,
            });
            for (const k of Object.keys(total)) total[k] += summary[k] || 0;
            items
                .filter((r) => r.result === 'fixed' || r.result === 'error')
                .forEach((r) => console.log('[cron-reconcile]', JSON.stringify(r)));
            cursor = nextCursor;
        } while (cursor);
        console.log('[cron-reconcile] done', total);
        return res.json(total);
    } catch (err) {
        console.error('[cron-reconcile]', err);
        return res.status(500).json({ error: err.message });
    }
});

// ── RTDN helpers ─────────────────────────────────────────────────────────────

/**
 * True when the garage's embedded summary belongs to [purchaseToken]. After an
 * upgrade the garage tracks the new purchase, so events for the replaced one
 * must not touch it. Summaries written before tokens were stored match any.
 */
async function _garageTracksToken(garageId, purchaseToken) {
    const snap = await db.collection('garages').doc(garageId).get();
    const tracked = snap.data()?.subscription?.purchaseToken;
    return !tracked || tracked === purchaseToken;
}

/**
 * Re-verify with Google Play (subscriptionsv2) and extend the subscription
 * expiryDate in Firestore.
 */
async function _handleRenewal(purchaseToken) {
    let googleData;
    try {
        googleData = await verifySubscriptionPurchase(purchaseToken);
    } catch (err) {
        // Permanent answers from Google: nothing to extend, don't retry.
        if (/already expired|not active|No subscription line item/.test(err.message)) {
            console.warn('[rtdn-webhook] Renewal not applicable:', err.message);
            return;
        }
        // Anything else (API disabled, quota, network, bad credentials) is
        // transient: fail the request so Pub/Sub re-delivers it.
        console.error('[rtdn-webhook] Renewal verification failed, will retry:', err.message);
        throw err;
    }

    const newExpiryDate = googleData.expiryDate ? new Date(googleData.expiryDate) : null;

    // Find matching subscription document(s) by purchaseToken
    const snap = await db
        .collection('subscriptions')
        .where('purchaseToken', '==', purchaseToken)
        .get();

    if (snap.empty) {
        console.warn('[rtdn-webhook] No Firestore subscription found for token (renewal)');
        return;
    }

    const batch = db.batch();
    for (const doc of snap.docs) {
        if (doc.data().status === 'replaced') continue;
        batch.update(doc.ref, {
            status: 'active',
            basePlanId: googleData.basePlanId || doc.data().basePlanId || '',
            autoRenew: googleData.autoRenew ?? true,
            subscriptionState: googleData.subscriptionState || '',
            ...(newExpiryDate ? { expiryDate: newExpiryDate } : {}),
            updatedAt: new Date(),
        });

        // Update the parent garage doc too
        const garageId = doc.data().garageId;
        if (garageId && await _garageTracksToken(garageId, purchaseToken)) {
            batch.update(db.collection('garages').doc(garageId), {
                'subscription.status': 'active',
                'subscription.autoRenew': googleData.autoRenew ?? true,
                ...(newExpiryDate ? { 'subscription.expiryDate': newExpiryDate } : {}),
            });
        }
    }
    await batch.commit();
    console.log('[rtdn-webhook] Renewal synced to Firestore');
}

/**
 * The user turned off auto-renew. They keep access until expiryDate, after
 * which SUBSCRIPTION_EXPIRED (12) arrives and _handleCancellation runs.
 */
async function _handleAutoRenewOff(purchaseToken) {
    const snap = await db
        .collection('subscriptions')
        .where('purchaseToken', '==', purchaseToken)
        .get();

    if (snap.empty) {
        console.warn('[rtdn-webhook] No Firestore subscription found for token (auto-renew off)');
        return;
    }

    const batch = db.batch();
    for (const doc of snap.docs) {
        if (doc.data().status === 'replaced') continue;
        batch.update(doc.ref, { autoRenew: false, updatedAt: new Date() });

        const garageId = doc.data().garageId;
        if (garageId && await _garageTracksToken(garageId, purchaseToken)) {
            batch.update(db.collection('garages').doc(garageId), {
                'subscription.autoRenew': false,
            });
        }
    }
    await batch.commit();
    console.log('[rtdn-webhook] Auto-renew turned off in Firestore');
}

/**
 * Mark subscription as canceled/expired in Firestore.
 */
async function _handleCancellation(purchaseToken) {
    const status = 'canceled';

    const snap = await db
        .collection('subscriptions')
        .where('purchaseToken', '==', purchaseToken)
        .get();

    if (snap.empty) {
        console.warn('[rtdn-webhook] No Firestore subscription found for token (cancellation)');
        return;
    }

    const batch = db.batch();
    for (const doc of snap.docs) {
        if (doc.data().status === 'replaced') continue;
        batch.update(doc.ref, { status, updatedAt: new Date() });

        const garageId = doc.data().garageId;
        if (garageId && await _garageTracksToken(garageId, purchaseToken)) {
            batch.update(db.collection('garages').doc(garageId), {
                'subscription.status': status,
            });
        }
    }
    await batch.commit();
    console.log(`[rtdn-webhook] Subscription status set to '${status}' in Firestore`);
}

module.exports = router;
