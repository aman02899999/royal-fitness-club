// E2E audit against the LIVE production site, using real (throwaway) Firebase
// Auth accounts, exercising the actual client SDK exactly as a real user's
// browser would. Runs only via GitHub Actions workflow_dispatch (needs real
// internet access to www.gstatic.com/firebasejs — blocked from the dev sandbox).
//
// Creates two disposable accounts under the example.com TLD (IANA-reserved
// for documentation/testing, never delivers mail), drives them through
// onboarding (incl. the just-fixed gender radio), checks tier gating, the
// Pro modal, and the full referral-credit round trip against the live
// Firestore rules — then deletes both accounts via self-service
// currentUser.delete() before exiting.
const { chromium } = require('playwright');

const SITE = 'https://royal-fitness-club-7adc1.web.app';
const results = [];
function record(name, pass, detail) {
  results.push({ name, pass: !!pass, detail: detail || '' });
  console.log((pass ? '✅ PASS' : '❌ FAIL') + ' — ' + name + (detail ? ' :: ' + detail : ''));
}

(async () => {
  const browser = await chromium.launch();
  const page = await (await browser.newContext()).newPage();
  const consoleErrors = [];
  page.on('pageerror', e => consoleErrors.push('PAGEERROR: ' + e.message));
  page.on('console', m => { if (m.type() === 'error') consoleErrors.push('CONSOLE: ' + m.text()); });

  await page.goto(SITE, { waitUntil: 'networkidle', timeout: 60000 });
  await page.waitForFunction(() => typeof firebase !== 'undefined' && firebase.apps && firebase.apps.length > 0, { timeout: 30000 });
  record('Firebase SDK loads on live site', true);

  const stamp = Date.now();
  const emailA = `rfc-qa-a-${stamp}@example.com`;
  const emailB = `rfc-qa-b-${stamp}@example.com`;
  const pw = 'QaTest#' + stamp;

  // ============================================================
  // ACCOUNT A — outsider auto-provision + onboarding + gender fix
  // ============================================================
  const createA = await page.evaluate(async ({ email, pw }) => {
    try { const c = await firebase.auth().createUserWithEmailAndPassword(email, pw); return { ok: true, uid: c.user.uid }; }
    catch (e) { return { ok: false, error: e.message }; }
  }, { email: emailA, pw });
  record('Create dummy account A', createA.ok, JSON.stringify(createA));
  if (!createA.ok) throw new Error('Cannot continue without account A: ' + createA.error);

  await page.waitForTimeout(3000); // let onAuthStateChanged + Firestore auto-create settle

  const stateA = await page.evaluate(() => ({
    userSet: typeof user !== 'undefined' && !!user,
    uid: (typeof user !== 'undefined' && user) ? user.uid : null,
    plan: (typeof user !== 'undefined' && user) ? user.plan : null,
    gymMember: (typeof user !== 'undefined' && user) ? user.gymMember : null,
    trialEnd: (typeof user !== 'undefined' && user) ? user.trialEnd : null,
    tier: typeof window.rfcTier === 'function' ? window.rfcTier() : 'MISSING',
  }));
  record('Outsider profile auto-created with correct fields', stateA.userSet && stateA.uid === createA.uid && stateA.plan === 'free' && stateA.gymMember === false, JSON.stringify(stateA));
  record('1-month trial anchor set on signup', !!stateA.trialEnd, 'trialEnd=' + stateA.trialEnd);
  record('Tier resolves to "free" within trial window', stateA.tier === 'free', 'tier=' + stateA.tier);

  // ---- Onboarding: goal -> gender (THE FIX) -> body stats -> activity ----
  await page.evaluate(() => { document.getElementById('ob-overlay').style.display = 'flex'; obGoTo(1); });
  await page.evaluate(() => { obSelectGoal(document.querySelector('.ob-goal-card[data-goal="loss"]')); obGoTo(2); });

  const femaleBox = await page.evaluate(() => {
    const r = document.getElementById('ob-gen-f').getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  });
  await page.mouse.click(femaleBox.x, femaleBox.y); // real tap, not a programmatic .click()
  await page.waitForTimeout(150);
  const genderState = await page.evaluate(() => ({
    checked: document.querySelector('input[name="ob-gender"][value="female"]').checked,
    highlighted: document.getElementById('ob-gen-f').classList.contains('selected'),
  }));
  record('Onboarding: tapping Female selects it', genderState.checked, JSON.stringify(genderState));
  record('Onboarding: Female shows the visual highlight (regression check)', genderState.highlighted, JSON.stringify(genderState));

  await page.evaluate(() => {
    document.getElementById('ob-age').value = '29';
    document.getElementById('ob-diet').value = 'veg';
    obStep2Next();
  });
  record('Onboarding: step 2 -> 3 transition', await page.evaluate(() => document.getElementById('ob-step-3').classList.contains('active')));

  await page.evaluate(() => {
    document.getElementById('ob-height').value = '165';
    document.getElementById('ob-weight').value = '60';
    obStep3Next();
    obSelectAct(document.querySelector('.ob-act-item'));
  });

  // Fetch/sync A's referral code (needed for B's referral test below)
  const refCodeA = await page.evaluate(() => { switchScreen('referrals', null); return getRefCode(); });
  record('A has a usable referral code', !!refCodeA && refCodeA !== '—', 'code=' + refCodeA);
  await page.waitForTimeout(1500); // let syncRefCodeToFirestore land

  await page.evaluate(() => { document.getElementById('ob-overlay').style.display = 'flex'; obGoTo(5); obGoTo(6); obGeneratePlan(); });
  await page.waitForTimeout(4000); // wizard's own 3.2s loading-message delay

  const calcResult = await page.evaluate(() => ({
    hasLastRes: typeof lastRes !== 'undefined' && !!lastRes,
    bmi: (typeof lastRes !== 'undefined' && lastRes) ? lastRes.bmi : null,
    bf: (typeof lastRes !== 'undefined' && lastRes) ? lastRes.bf : null,
    targetCals: (typeof lastRes !== 'undefined' && lastRes) ? lastRes.targetCals : null,
    onboarded: (typeof user !== 'undefined' && user) ? localStorage.getItem('rfc_onboarded_' + user.uid) === '1' : null,
  }));
  record('Onboarding calculation completes with sane values (female path)', calcResult.hasLastRes && Number.isFinite(calcResult.bmi) && Number.isFinite(calcResult.bf) && Number.isFinite(calcResult.targetCals), JSON.stringify(calcResult));
  record('Onboarded flag persisted', calcResult.onboarded === true);

  // ---- Dashboard + tier gating on real screens ----
  await page.evaluate(() => switchScreen('dashboard', null));
  await page.waitForTimeout(200);
  record('Dashboard renders after onboarding', await page.evaluate(() => document.getElementById('screen-dashboard').classList.contains('sc-active')));

  await page.evaluate(() => switchScreen('workouts', null));
  await page.waitForTimeout(250);
  record('Free-tier user NOT gated on a free screen (workouts)', !(await page.evaluate(() => !!document.getElementById('rfc-gate-overlay'))));

  await page.evaluate(() => switchScreen('bloodai', null));
  await page.waitForTimeout(250);
  const bloodaiGate = await page.evaluate(() => {
    const ov = document.getElementById('rfc-gate-overlay');
    return { gated: !!ov, icon: ov ? ov.querySelector('.rfc-gate-icon').innerHTML : null };
  });
  record('Free-tier user correctly upsell-gated on a Pro screen (bloodai)', bloodaiGate.gated && bloodaiGate.icon.includes('👑'), JSON.stringify(bloodaiGate));

  // ---- Pro modal (no real payment attempted) ----
  await page.evaluate(() => { window.rfcRemoveGate(); openModal('promodal'); });
  await page.waitForTimeout(200);
  const proModal = await page.evaluate(() => Array.from(document.querySelectorAll('#promodal .bpro')).map(b => b.textContent.replace(/\s+/g, ' ').trim()));
  record('Pro modal shows all 4 duration plans', proModal.length === 4, JSON.stringify(proModal));
  await page.evaluate(() => closeModal('promodal'));

  // ============================================================
  // ACCOUNT B — signs up using A's referral code
  // ============================================================
  await page.evaluate(async () => { await firebase.auth().signOut(); });
  await page.waitForTimeout(500);

  const createB = await page.evaluate(async ({ email, pw }) => {
    try { const c = await firebase.auth().createUserWithEmailAndPassword(email, pw); return { ok: true, uid: c.user.uid }; }
    catch (e) { return { ok: false, error: e.message }; }
  }, { email: emailB, pw });
  record('Create dummy account B', createB.ok, JSON.stringify(createB));
  await page.waitForTimeout(3000);

  await page.evaluate(() => {
    document.getElementById('ob-overlay').style.display = 'flex'; obGoTo(1);
    obSelectGoal(document.querySelector('.ob-goal-card[data-goal="gain"]'));
    obGoTo(2);
    document.querySelector('input[name="ob-gender"][value="male"]').click();
    document.getElementById('ob-age').value = '24';
    document.getElementById('ob-diet').value = 'nonveg';
    obStep2Next();
    document.getElementById('ob-height').value = '175';
    document.getElementById('ob-weight').value = '70';
  });
  await page.evaluate((code) => { document.getElementById('ob-refcode').value = code; }, refCodeA);
  await page.evaluate(() => { obStep3Next(); obSelectAct(document.querySelector('.ob-act-item')); obGoTo(5); obGoTo(6); obGeneratePlan(); });
  await page.waitForTimeout(6000); // wizard delay + creditReferrer's Firestore round trip

  const bWallet = await page.evaluate(async () => {
    try { const d = await firebase.firestore().collection('wallets').doc(user.uid).get(); return d.exists ? d.data() : null; }
    catch (e) { return { error: e.message }; }
  });
  record("B's cloud wallet shows exactly the +20 referral welcome bonus", !!bWallet && bWallet.balance === 20, JSON.stringify(bWallet));

  // Sign back in as A to verify the +80 landed (rules only let the owner read their own wallet)
  await page.evaluate(async () => { await firebase.auth().signOut(); });
  await page.waitForTimeout(500);
  const loginA = await page.evaluate(async ({ email, pw }) => {
    try { await firebase.auth().signInWithEmailAndPassword(email, pw); return { ok: true }; }
    catch (e) { return { ok: false, error: e.message }; }
  }, { email: emailA, pw });
  record('Sign back in as A', loginA.ok, JSON.stringify(loginA));
  await page.waitForTimeout(2500);

  const aWallet = await page.evaluate(async () => {
    try { const d = await firebase.firestore().collection('wallets').doc(user.uid).get(); return d.exists ? d.data() : null; }
    catch (e) { return { error: e.message }; }
  });
  record("A's cloud wallet credited exactly +80 for the referral", !!aWallet && aWallet.balance === 80, JSON.stringify(aWallet));

  // ============================================================
  // CLEANUP — self-delete both throwaway accounts (no admin creds needed)
  // ============================================================
  const cleanupA = await page.evaluate(async () => {
    try { await firebase.auth().currentUser.delete(); return { ok: true }; }
    catch (e) { return { ok: false, error: e.message }; }
  });
  record('Cleanup: dummy account A deleted', cleanupA.ok, JSON.stringify(cleanupA));

  const loginB = await page.evaluate(async ({ email, pw }) => {
    try { await firebase.auth().signInWithEmailAndPassword(email, pw); return { ok: true }; }
    catch (e) { return { ok: false, error: e.message }; }
  }, { email: emailB, pw });
  await page.waitForTimeout(1000);
  const cleanupB = await page.evaluate(async () => {
    try { await firebase.auth().currentUser.delete(); return { ok: true }; }
    catch (e) { return { ok: false, error: e.message }; }
  });
  record('Cleanup: dummy account B deleted', loginB.ok && cleanupB.ok, JSON.stringify({ loginB, cleanupB }));

  const relevantErrors = consoleErrors.filter(e => !/ERR_TUNNEL|ERR_CONNECTION|AnalyticsService|firebase is not defined/.test(e));
  record('No unexpected JS console/page errors during the full run', relevantErrors.length === 0, JSON.stringify(relevantErrors.slice(0, 15)));

  console.log('\n=== SUMMARY ===');
  const failed = results.filter(r => !r.pass);
  console.log(`${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length) {
    console.log('FAILED CHECKS:');
    failed.forEach(f => console.log(' - ' + f.name + ': ' + f.detail));
  }
  console.log('RESULTS_JSON:' + JSON.stringify(results));

  await browser.close();
  process.exit(failed.length > 0 ? 1 : 0);
})().catch(e => {
  console.error('FATAL HARNESS ERROR:', e.stack || e.message);
  console.log('RESULTS_JSON:' + JSON.stringify(results));
  process.exit(2);
});
