'use strict';

/**
 * functions/index.js — Firebase Cloud Functions
 * Royal Fitness Club SaaS Platform
 *
 * Endpoints:
 *   createRazorpayOrder    — creates a server-side Razorpay order (subscription)
 *   verifyRazorpayPayment  — verifies payment signature and activates subscription
 *   createPDFOrder         — creates a Razorpay order for PDF purchase
 *   recordPDFPurchase      — verifies payment signature and writes pdf_purchases
 *   razorpayWebhook        — handles Razorpay webhook events
 *   expireSubscriptions    — daily sweep to downgrade expired subscriptions
 *   createMember           — admin-only: creates Auth user + Firestore member doc
 *
 * Secrets (set once via Firebase CLI, stored in Google Secret Manager):
 *   firebase functions:secrets:set RAZORPAY_KEY_ID
 *   firebase functions:secrets:set RAZORPAY_KEY_SECRET
 *   firebase functions:secrets:set RAZORPAY_WEBHOOK_SECRET
 *
 * ⚠️  NEVER commit real credentials to source control.
 */

const functions = require('firebase-functions');
const { defineSecret } = require('firebase-functions/params');
const admin = require('firebase-admin');
const Razorpay = require('razorpay');
const crypto = require('crypto');
const cors = require('cors')({ origin: true });
admin.initializeApp();

// ---------------------------------------------------------------------------
// Secret definitions — values resolved at function invocation time
// ---------------------------------------------------------------------------
const RZP_KEY_ID = defineSecret('RAZORPAY_KEY_ID');
const RZP_KEY_SECRET = defineSecret('RAZORPAY_KEY_SECRET');
const RZP_WEBHOOK_SECRET = defineSecret('RAZORPAY_WEBHOOK_SECRET');

// Lazily creates a Razorpay instance inside a function invocation where
// secrets are available. Must NOT be called at module load time.
const getRazorpay = () => new Razorpay({
  key_id: RZP_KEY_ID.value(),
  key_secret: RZP_KEY_SECRET.value(),
});

// ---------------------------------------------------------------------------
// Plan amounts (in paise — 1 INR = 100 paise)
// royal_pro is sold in four durations; royal_elite is always 1 month.
// This table is the single source of truth for both what Razorpay actually
// charges (the order amount) and what expiry/entitlement the server grants
// after payment — the client's requested plan/months are never trusted.
// ---------------------------------------------------------------------------
const PRO_PLAN_AMOUNTS = { 1: 49900, 3: 129900, 6: 239900, 12: 399900 }; // ₹499 / ₹1,299 / ₹2,399 / ₹3,999
const ELITE_AMOUNT = 199900; // ₹1,999

function resolvePlanAmount(plan, months) {
  if (plan === 'royal_pro') {
    const m = PRO_PLAN_AMOUNTS[months] ? months : 1;
    return { months: m, amount: PRO_PLAN_AMOUNTS[m] };
  }
  if (plan === 'royal_elite') {
    return { months: 1, amount: ELITE_AMOUNT };
  }
  return null;
}

// ---------------------------------------------------------------------------
// PDF product catalog
// ---------------------------------------------------------------------------
const PDF_CATALOG = {
  anabolic_full_guide: { amount: 29900, name: 'Anabolic Full Guide' },
  fitness_mindset:     { amount: 29900, name: 'Fitness & Mindset Guidance' },
};

// ---------------------------------------------------------------------------
// createRazorpayOrder — HTTPS Callable
// ---------------------------------------------------------------------------
exports.createRazorpayOrder = functions
  .runWith({ secrets: [RZP_KEY_ID, RZP_KEY_SECRET] })
  .https.onCall(async (data, context) => {
    if (!context.auth) {
      throw new functions.https.HttpsError('unauthenticated', 'You must be logged in to create a payment order.');
    }

    const { plan, months } = data;
    const uid = context.auth.uid;
    const resolved = resolvePlanAmount(plan, months);

    if (!resolved) {
      throw new functions.https.HttpsError('invalid-argument', `Invalid plan "${plan}". Valid options: royal_pro, royal_elite.`);
    }
    const { amount, months: resolvedMonths } = resolved;

    try {
      const order = await getRazorpay().orders.create({
        amount,
        currency: 'INR',
        receipt: `rfc_${uid}_${Date.now()}`,
        notes: { uid, plan, months: resolvedMonths },
      });

      await admin.firestore().collection('payment_orders').doc(order.id).set({
        orderId: order.id,
        uid,
        plan,
        months: resolvedMonths,
        amount,
        currency: 'INR',
        status: 'created',
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      });

      console.log('[createRazorpayOrder] Order created:', order.id, uid, plan, resolvedMonths + 'mo');
      return { orderId: order.id, amount, currency: 'INR', keyId: RZP_KEY_ID.value() };
    } catch (err) {
      console.error('[createRazorpayOrder] Error:', err);
      throw new functions.https.HttpsError('internal', 'Failed to create Razorpay order. Please try again.');
    }
  });

// ---------------------------------------------------------------------------
// verifyRazorpayPayment — HTTPS Callable
// ---------------------------------------------------------------------------
exports.verifyRazorpayPayment = functions
  .runWith({ secrets: [RZP_KEY_SECRET] })
  .https.onCall(async (data, context) => {
    if (!context.auth) {
      throw new functions.https.HttpsError('unauthenticated', 'You must be logged in to verify a payment.');
    }

    const { orderId, paymentId, signature } = data;
    const uid = context.auth.uid;

    if (!orderId || !paymentId || !signature) {
      throw new functions.https.HttpsError('invalid-argument', 'orderId, paymentId, and signature are all required.');
    }

    const expectedSignature = crypto
      .createHmac('sha256', RZP_KEY_SECRET.value())
      .update(`${orderId}|${paymentId}`)
      .digest('hex');

    if (expectedSignature !== signature) {
      console.warn('[verifyRazorpayPayment] Signature mismatch for order:', orderId);
      throw new functions.https.HttpsError('invalid-argument', 'Payment signature verification failed. The payment may have been tampered with.');
    }

    try {
      const db = admin.firestore();

      // The order record created server-side in createRazorpayOrder is the
      // ONLY source of truth for plan/amount/months — a client-supplied
      // plan was previously trusted here, letting someone who legitimately
      // paid for royal_pro pass plan:'royal_elite' and get upgraded past
      // what they paid for.
      const orderRef = db.collection('payment_orders').doc(orderId);
      const orderSnap = await orderRef.get();
      if (!orderSnap.exists) {
        throw new functions.https.HttpsError('not-found', 'Unknown order.');
      }
      const order = orderSnap.data();
      if (order.uid !== uid) {
        throw new functions.https.HttpsError('permission-denied', 'This order does not belong to you.');
      }

      // Idempotent: a signature stays valid forever, so without this check
      // the same valid orderId/paymentId/signature could be replayed from
      // the console indefinitely to keep pushing expiryDate forward for
      // free after paying once.
      if (order.status === 'paid' || order.status === 'captured') {
        console.log('[verifyRazorpayPayment] Already processed, no-op:', orderId);
        return { success: true, alreadyProcessed: true };
      }

      const { plan, months } = order;
      const resolved = resolvePlanAmount(plan, months);
      if (!resolved) {
        throw new functions.https.HttpsError('internal', 'Order has an invalid plan/months.');
      }

      const batch = db.batch();
      const now = admin.firestore.FieldValue.serverTimestamp();

      const expiryDate = new Date();
      expiryDate.setMonth(expiryDate.getMonth() + resolved.months);
      const expiryTimestamp = admin.firestore.Timestamp.fromDate(expiryDate);
      const amountInRupees = Math.round(resolved.amount / 100);

      const subRef = db.collection('subscriptions').doc();
      batch.set(subRef, {
        uid, plan, status: 'active',
        amount: amountInRupees, currency: 'INR', months: resolved.months,
        razorpayOrderId: orderId, razorpayPaymentId: paymentId,
        startDate: now, expiryDate: expiryTimestamp,
        createdAt: now, updatedAt: now,
      });

      batch.update(db.collection('users').doc(uid), {
        plan, planMonths: resolved.months, subscriptionId: subRef.id,
        expiryDate: expiryTimestamp, lastPaymentId: paymentId, updatedAt: now,
      });

      batch.update(orderRef, {
        status: 'paid', paymentId, verifiedAt: now,
      });

      await batch.commit();
      console.log('[verifyRazorpayPayment] Subscription activated:', subRef.id, uid, plan, resolved.months + 'mo');
      return { success: true, subscriptionId: subRef.id };
    } catch (err) {
      if (err instanceof functions.https.HttpsError) throw err;
      console.error('[verifyRazorpayPayment] Firestore batch error:', err);
      throw new functions.https.HttpsError('internal', 'Payment verified but subscription activation failed. Contact support with payment ID: ' + paymentId);
    }
  });

// ---------------------------------------------------------------------------
// createPDFOrder — HTTPS Callable
// ---------------------------------------------------------------------------
exports.createPDFOrder = functions
  .runWith({ secrets: [RZP_KEY_ID, RZP_KEY_SECRET] })
  .https.onCall(async (data, context) => {
    if (!context.auth) {
      throw new functions.https.HttpsError('unauthenticated', 'You must be logged in.');
    }

    const uid = context.auth.uid;
    const itemId = data?.itemId ?? 'anabolic_full_guide';

    if (typeof itemId !== 'string' || !Object.hasOwn(PDF_CATALOG, itemId)) {
      throw new functions.https.HttpsError('invalid-argument', `Unknown product: ${itemId}`);
    }
    const { amount } = PDF_CATALOG[itemId];

    const existing = await admin.firestore()
      .collection('pdf_purchases').doc(uid)
      .collection('items').doc(itemId).get();
    if (existing.exists) {
      throw new functions.https.HttpsError('already-exists', 'You have already purchased this guide.');
    }

    let order;
    try {
      order = await getRazorpay().orders.create({
        amount,
        currency: 'INR',
        receipt: `pdf_${uid.slice(-8)}_${Date.now()}`,
        notes: { uid, itemId },
      });
    } catch (err) {
      console.error('[createPDFOrder] Razorpay order error:', err);
      throw new functions.https.HttpsError('internal', 'Could not create payment order. Please try again.');
    }

    await admin.firestore().collection('payment_orders').doc(order.id).set({
      uid, itemId, type: 'pdf_purchase',
      amount, currency: 'INR', status: 'pending',
      razorpayOrderId: order.id,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    console.log('[createPDFOrder] Order created:', order.id, uid, itemId);
    return { orderId: order.id, keyId: RZP_KEY_ID.value(), amount, currency: 'INR' };
  });

// ---------------------------------------------------------------------------
// recordPDFPurchase — HTTPS Callable
// ---------------------------------------------------------------------------
function validSignature(message, signature, secret) {
  if (typeof signature !== 'string' || !/^[a-f0-9]{64}$/i.test(signature)) return false;
  const expected = crypto.createHmac('sha256', secret).update(message).digest();
  return crypto.timingSafeEqual(expected, Buffer.from(signature, 'hex'));
}

async function fulfillPDFOrder(db, orderRef, { uid, itemId, paymentId, capturedPayment }) {
  return db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(orderRef);
    const order = snapshot.data();
    if (!order || order.type !== 'pdf_purchase' || order.uid !== uid || order.itemId !== itemId) {
      throw new functions.https.HttpsError('permission-denied', 'Payment order does not match this purchase.');
    }

    if (capturedPayment.amount !== order.amount || capturedPayment.currency !== order.currency) {
      throw new functions.https.HttpsError('failed-precondition', 'Captured payment does not match the order total.');
    }

    if (order.status === 'paid') {
      if (order.paymentId === paymentId) return;
      throw new functions.https.HttpsError('already-exists', 'This order has already been fulfilled.');
    }

    const purchaseRef = db.collection('pdf_purchases').doc(uid).collection('items').doc(itemId);
    const purchase = await transaction.get(purchaseRef);
    const now = admin.firestore.FieldValue.serverTimestamp();

    if (!purchase.exists) {
      transaction.set(purchaseRef, {
        uid, itemId, orderId: orderRef.id, paymentId, amount: order.amount / 100,
        currency: order.currency, purchasedAt: now,
      });
    }
    transaction.update(orderRef, { status: 'paid', paymentId, verifiedAt: now });
  });
}

exports.recordPDFPurchase = functions
  .runWith({ secrets: [RZP_KEY_ID, RZP_KEY_SECRET] })
  .https.onCall(async (data, context) => {
    if (!context.auth) {
      throw new functions.https.HttpsError('unauthenticated', 'You must be logged in.');
    }

    const { orderId, paymentId, signature, itemId = 'anabolic_full_guide' } = data || {};
    if (typeof itemId !== 'string' || !Object.hasOwn(PDF_CATALOG, itemId) ||
        typeof orderId !== 'string' || !/^order_[a-zA-Z0-9]+$/.test(orderId) ||
        typeof paymentId !== 'string' || !/^pay_[a-zA-Z0-9]+$/.test(paymentId)) {
      throw new functions.https.HttpsError('invalid-argument', 'A valid product, order and payment ID are required.');
    }

    const db = admin.firestore();
    const orderRef = db.collection('payment_orders').doc(orderId);
    const uid = context.auth.uid;
    const order = (await orderRef.get()).data();
    if (!order || order.type !== 'pdf_purchase' || order.uid !== uid || order.itemId !== itemId) {
      throw new functions.https.HttpsError('permission-denied', 'Payment order does not match this purchase.');
    }
    if (!validSignature(`${orderRef.id}|${paymentId}`, signature, RZP_KEY_SECRET.value())) {
      throw new functions.https.HttpsError('invalid-argument', 'Payment signature verification failed.');
    }
    if (order.status === 'paid' && order.paymentId === paymentId) return { success: true };

    const payment = await getRazorpay().payments.fetch(paymentId);
    if (payment.order_id !== orderRef.id || payment.status !== 'captured') {
      throw new functions.https.HttpsError('failed-precondition', 'Payment is awaiting capture. Check your library shortly.');
    }

    await fulfillPDFOrder(db, orderRef, { uid, itemId, paymentId, capturedPayment: payment });
    return { success: true };
  });

// ---------------------------------------------------------------------------
// razorpayWebhook — HTTPS Request
// ---------------------------------------------------------------------------
exports.razorpayWebhook = functions
  .runWith({ secrets: [RZP_WEBHOOK_SECRET] })
  .https.onRequest((req, res) => {
    cors(req, res, async () => {
      if (req.method !== 'POST') return res.status(405).send('Method Not Allowed');

      const webhookSecret = RZP_WEBHOOK_SECRET.value();
      const incomingSignature = req.headers['x-razorpay-signature'];

      if (!webhookSecret || !Buffer.isBuffer(req.rawBody) ||
          !validSignature(req.rawBody, incomingSignature, webhookSecret)) {
        return res.status(400).send('Invalid signature');
      }

      const event = req.body.event;
      const paymentEntity = req.body.payload?.payment?.entity;
      const payload = paymentEntity || req.body.payload?.subscription?.entity;
      console.log('[razorpayWebhook] Received event:', event);

      const db = admin.firestore();

      try {
        if (event === 'payment.captured') {
          const orderId = paymentEntity?.order_id;
          if (!orderId) return res.json({ received: true });

          const orderDoc = await db.collection('payment_orders').doc(orderId).get();
          if (orderDoc.exists) {
            const order = orderDoc.data();
            const { uid, plan, months, status } = order;
            if (order.type === 'pdf_purchase') {
              if (paymentEntity.status !== 'captured' || !paymentEntity.id) {
                return res.status(400).send('Invalid captured payment');
              }
              try {
                await fulfillPDFOrder(db, orderDoc.ref, {
                  uid, itemId: order.itemId, paymentId: paymentEntity.id, capturedPayment: paymentEntity,
                });
              } catch (err) {
                console.error('[razorpayWebhook] PDF fulfillment failed:', orderId, err);
                if (err instanceof functions.https.HttpsError) return res.status(400).send('Invalid PDF payment');
                return res.status(500).send('PDF fulfillment unavailable');
              }
              return res.json({ received: true });
            }
            const webhookAt = admin.firestore.FieldValue.serverTimestamp();

            if (status === 'paid' || status === 'captured') {
              await db.collection('payment_orders').doc(orderId).update({ webhookAt });
              return res.json({ received: true });
            }

            const resolved = resolvePlanAmount(plan, months);
            const expiryDate = new Date();
            expiryDate.setMonth(expiryDate.getMonth() + (resolved ? resolved.months : 1));
            const expiryTimestamp = admin.firestore.Timestamp.fromDate(expiryDate);

            await db.collection('users').doc(uid).update({ plan, planMonths: resolved ? resolved.months : 1, updatedAt: webhookAt, expiryDate: expiryTimestamp });
            await db.collection('payment_orders').doc(orderId).update({ status: 'captured', webhookAt });
            console.log('[razorpayWebhook] payment.captured: user plan updated:', uid, plan);
          }
        } else if (event === 'payment.failed') {
          const orderId = paymentEntity?.order_id;
          if (orderId) {
            const orderRef = db.collection('payment_orders').doc(orderId);
            await db.runTransaction(async (transaction) => {
              const order = (await transaction.get(orderRef)).data();
              if (!order || order.status === 'paid' || order.status === 'captured') return;
              transaction.update(orderRef, {
                status: 'failed',
                failureReason: paymentEntity?.error_description || 'Unknown error',
                webhookAt: admin.firestore.FieldValue.serverTimestamp(),
              });
            });
          }
        } else if (event === 'subscription.cancelled') {
          const razorSubId = payload?.id;
          if (razorSubId) {
            const subSnap = await db.collection('subscriptions')
              .where('razorpaySubscriptionId', '==', razorSubId).limit(1).get();
            if (!subSnap.empty) {
              const subDoc = subSnap.docs[0];
              const uid = subDoc.data().uid;
              const batch = db.batch();
              batch.update(subDoc.ref, { status: 'cancelled', cancelledAt: admin.firestore.FieldValue.serverTimestamp() });
              if (uid) batch.update(db.collection('users').doc(uid), { plan: 'free', updatedAt: admin.firestore.FieldValue.serverTimestamp() });
              await batch.commit();
              console.log('[razorpayWebhook] subscription.cancelled:', uid, razorSubId);
            }
          }
        } else {
          console.log('[razorpayWebhook] Unhandled event:', event);
        }

        return res.json({ received: true });
      } catch (err) {
        console.error('[razorpayWebhook] Error for event', event, ':', err);
        return res.json({ received: true, error: err.message });
      }
    });
  });

// ---------------------------------------------------------------------------
// expireSubscriptions — Scheduled (daily, no secrets needed)
// ---------------------------------------------------------------------------
exports.expireSubscriptions = functions.pubsub
  .schedule('every 24 hours')
  .timeZone('Asia/Kolkata')
  .onRun(async () => {
    const db = admin.firestore();
    const now = admin.firestore.Timestamp.now();

    const snap = await db.collection('subscriptions')
      .where('status', 'in', ['active', 'trial'])
      .where('expiryDate', '<=', now)
      .get();

    if (snap.empty) { console.log('[expireSubscriptions] No expired subscriptions.'); return null; }

    let batch = db.batch();
    let ops = 0;
    const commits = [];

    for (const doc of snap.docs) {
      const { uid } = doc.data();
      batch.update(doc.ref, { status: 'expired', updatedAt: admin.firestore.FieldValue.serverTimestamp() });
      batch.update(db.collection('users').doc(uid), { plan: 'free', subscriptionId: null, updatedAt: admin.firestore.FieldValue.serverTimestamp() });
      ops += 2;
      if (ops >= 450) { commits.push(batch.commit()); batch = db.batch(); ops = 0; }
    }
    if (ops > 0) commits.push(batch.commit());
    await Promise.all(commits);

    console.log('[expireSubscriptions] Expired', snap.size, 'subscriptions.');
    return null;
  });

// ---------------------------------------------------------------------------
// createMember — Admin-only Callable (no secrets needed)
// ---------------------------------------------------------------------------
exports.createMember = functions.https.onCall(async (data, context) => {
  if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'Must be logged in.');

  const callerDoc = await admin.firestore().collection('users').doc(context.auth.uid).get();
  if (!callerDoc.exists || callerDoc.data().role !== 'admin') {
    throw new functions.https.HttpsError('permission-denied', 'Admin role required.');
  }

  const { name, email, password, phone, membershipExpiry } = data;
  if (!name || !email || !password) throw new functions.https.HttpsError('invalid-argument', 'name, email and password are required.');
  if (password.length < 6) throw new functions.https.HttpsError('invalid-argument', 'Password must be at least 6 characters.');
  if (!membershipExpiry) throw new functions.https.HttpsError('invalid-argument', 'membershipExpiry is required.');

  const userRecord = await admin.auth().createUser({ email, password, displayName: name });
  const uid = userRecord.uid;
  const expiryDate = new Date(membershipExpiry);

  await admin.firestore().collection('users').doc(uid).set({
    uid, name, email, phone: phone || '',
    role: 'member', plan: 'free', status: 'active',
    membershipExpiry: admin.firestore.Timestamp.fromDate(expiryDate),
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    lastLogin: admin.firestore.FieldValue.serverTimestamp(),
  });

  console.log('[createMember] Created member:', uid, email);
  return { uid };
});

// ---------------------------------------------------------------------------
// deleteMember — Admin-only Callable
// Deletes the Firebase Auth user AND the Firestore user document
// ---------------------------------------------------------------------------
exports.deleteMember = functions.https.onCall(async (data, context) => {
  if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'Must be logged in.');

  const callerDoc = await admin.firestore().collection('users').doc(context.auth.uid).get();
  if (!callerDoc.exists || callerDoc.data().role !== 'admin') {
    throw new functions.https.HttpsError('permission-denied', 'Admin role required.');
  }

  const { uid } = data;
  if (!uid) throw new functions.https.HttpsError('invalid-argument', 'uid is required.');
  if (uid === context.auth.uid) throw new functions.https.HttpsError('invalid-argument', 'Cannot delete your own account.');

  // Delete Firebase Auth user (ignore if already gone)
  try { await admin.auth().deleteUser(uid); } catch (e) {
    if (e.code !== 'auth/user-not-found') throw e;
  }

  // Delete Firestore document
  await admin.firestore().collection('users').doc(uid).delete();

  console.log('[deleteMember] Deleted member:', uid);
  return { success: true };
});
