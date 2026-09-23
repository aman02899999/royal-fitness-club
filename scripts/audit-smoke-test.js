// Live smoke test against production after the deep-audit security fix
// (PR #33) — confirms the plan-self-grant exploit is actually blocked by
// the deployed Firestore rules, not just fixed in source. Uses one
// disposable @example.com account (IANA-reserved test domain, never
// delivers mail), self-cleaned at the end.
const { chromium } = require('playwright');

(async () => {
  const browser = await chromium.launch();
  const page = await (await browser.newContext()).newPage();
  const pageErrors = [];
  page.on('pageerror', e => pageErrors.push(e.message));

  const result = { steps: [] };

  await page.goto('https://royal-fitness-club-7adc1.web.app', { waitUntil: 'networkidle', timeout: 60000 });
  await page.waitForFunction(() => typeof firebase !== 'undefined' && typeof applyUser === 'function', { timeout: 20000 });
  result.steps.push('app loaded');

  const email = `rfc-audit-smoke-${Date.now()}@example.com`;
  const pw = 'Smoke#' + Date.now();

  // 1. Create disposable account
  const create = await page.evaluate(async ({ email, pw }) => {
    try {
      const cred = await firebase.auth().createUserWithEmailAndPassword(email, pw);
      const uid = cred.user.uid;
      await firebase.firestore().collection('users').doc(uid).set({
        name: 'Audit Smoke Test', email, phone: '', role: 'member', gymMember: false,
        userType: 'outsider', status: 'active', plan: 'free', memberCode: null,
        createdAt: firebase.firestore.FieldValue.serverTimestamp(),
        lastLogin: firebase.firestore.FieldValue.serverTimestamp(),
      });
      return { ok: true, uid };
    } catch (e) { return { ok: false, error: e.message, code: e.code }; }
  }, { email, pw });
  result.accountCreate = create;
  if (!create.ok) { console.log('RESULT_JSON:', JSON.stringify(result)); await browser.close(); process.exit(2); }
  const uid = create.uid;

  // 2. Confirm the account can read its own profile (basic rules sanity check)
  result.selfRead = await page.evaluate(async (uid) => {
    try {
      const doc = await firebase.firestore().collection('users').doc(uid).get();
      return { ok: doc.exists, plan: doc.exists ? doc.data().plan : null };
    } catch (e) { return { ok: false, error: e.message }; }
  }, uid);

  // 3. THE KEY CHECK: attempt the exact exploit PR #33 closed — client
  // directly self-granting a paid plan with a fabricated payment id.
  result.exploitAttempt = await page.evaluate(async (uid) => {
    try {
      const farFuture = new Date(Date.now() + 365 * 86400000);
      await firebase.firestore().collection('users').doc(uid).update({
        plan: 'royal_elite',
        lastPaymentId: 'fake-' + Date.now(),
        expiryDate: firebase.firestore.Timestamp.fromDate(farFuture),
      });
      return { blocked: false, note: 'EXPLOIT SUCCEEDED — write was NOT rejected. Fix is not effective.' };
    } catch (e) {
      return { blocked: true, code: e.code, message: e.message };
    }
  }, uid);

  // 4. Confirm the plan field genuinely did NOT change after the attempt
  result.postExploitRead = await page.evaluate(async (uid) => {
    try {
      const doc = await firebase.firestore().collection('users').doc(uid).get();
      return { plan: doc.exists ? doc.data().plan : null };
    } catch (e) { return { error: e.message }; }
  }, uid);

  // 5. Cleanup
  result.cleanup = await page.evaluate(async () => {
    try { await firebase.auth().currentUser.delete(); return { ok: true }; }
    catch (e) { return { ok: false, error: e.message }; }
  });

  result.pageErrors = pageErrors;
  console.log('RESULT_JSON:', JSON.stringify(result, null, 2));
  await browser.close();
})().catch(e => { console.error('FATAL:', e.stack || e.message); process.exit(1); });
