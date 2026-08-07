// Narrow, surgical probe: create ONE throwaway account, fill onboarding
// fields, then call calculate() DIRECTLY with explicit try/catch capture
// inside the page context — to see the exact error the broader E2E test
// couldn't surface (its outer pageerror/console listeners caught nothing,
// suggesting the failure point needs a closer look).
const { chromium } = require('playwright');

(async () => {
  const browser = await chromium.launch();
  const page = await (await browser.newContext()).newPage();
  page.on('pageerror', e => console.log('PAGEERROR:', e.message, '\n', e.stack));
  page.on('console', m => { if (m.type() === 'error') console.log('CONSOLE ERROR:', m.text()); });

  await page.goto('https://royal-fitness-club-7adc1.web.app', { waitUntil: 'networkidle', timeout: 60000 });
  await page.waitForFunction(() => typeof calculate === 'function' && typeof obRunCalculation === 'function', { timeout: 15000 });

  const email = `rfc-probe-${Date.now()}@example.com`;
  const pw = 'Probe#' + Date.now();
  const create = await page.evaluate(async ({ email, pw }) => {
    try { const c = await firebase.auth().createUserWithEmailAndPassword(email, pw); return { ok: true, uid: c.user.uid }; }
    catch (e) { return { ok: false, error: e.message }; }
  }, { email, pw });
  console.log('CREATE:', JSON.stringify(create));
  if (!create.ok) { await browser.close(); process.exit(2); }

  await page.waitForFunction((uid) => typeof user !== 'undefined' && !!user && user.uid === uid, create.uid, { timeout: 20000 });
  console.log('USER POPULATED OK');

  // Fill the exact same DOM fields obRunCalculation would fill.
  const fillAndCall = await page.evaluate(() => {
    const out = { steps: [] };
    try {
      out.steps.push('setting fields');
      $('ia').value = 29;
      $('iw').value = 60;
      $('ih').value = 165;
      $('iwa').value = Math.round(60 * 0.52);
      $('iact').value = '1.55';
      $('idiet').value = 'veg';
      $('idietstyle').value = 'balanced';
      const goalR = document.querySelector('input[name="goal"][value="loss"]'); if (goalR) goalR.checked = true;
      const genR = document.querySelector('input[name="gender"][value="female"]'); if (genR) genR.checked = true;
      const wheyR = document.querySelector('input[name="whey"][value="yes"]');
      out.wheyYesExists = !!wheyR;
      const wheyChecked = document.querySelector('input[name="whey"]:checked');
      out.wheyCheckedBefore = wheyChecked ? wheyChecked.value : null;
      $('icaladj').value = 500;
      out.steps.push('fields set');
      out.domCheck = {
        ia: $('ia') ? $('ia').value : 'MISSING_ELEMENT',
        iw: $('iw') ? $('iw').value : 'MISSING_ELEMENT',
        ih: $('ih') ? $('ih').value : 'MISSING_ELEMENT',
        iact: $('iact') ? $('iact').value : 'MISSING_ELEMENT',
        idiet: $('idiet') ? $('idiet').value : 'MISSING_ELEMENT',
        idietstyle: $('idietstyle') ? $('idietstyle').value : 'MISSING_ELEMENT',
        icaladj: $('icaladj') ? $('icaladj').value : 'MISSING_ELEMENT',
        emptyst2: !!$('emptyst2'),
        rescont: !!$('rescont'),
      };
    } catch (e) {
      out.setupError = { message: e.message, stack: e.stack };
      return out;
    }
    try {
      out.steps.push('calling calculate()');
      calculate();
      out.steps.push('calculate() returned normally');
      out.lastResAfter = (typeof lastRes !== 'undefined' && lastRes) ? { bmi: lastRes.bmi, bf: lastRes.bf, targetCals: lastRes.targetCals } : null;
    } catch (e) {
      out.calculateError = { message: e.message, stack: e.stack };
    }
    return out;
  });
  console.log('FILL_AND_CALL_RESULT:', JSON.stringify(fillAndCall, null, 2));

  // Cleanup
  const cleanup = await page.evaluate(async () => {
    try { await firebase.auth().currentUser.delete(); return { ok: true }; }
    catch (e) { return { ok: false, error: e.message }; }
  });
  console.log('CLEANUP:', JSON.stringify(cleanup));

  await browser.close();
})().catch(e => { console.error('FATAL:', e.stack || e.message); process.exit(1); });
