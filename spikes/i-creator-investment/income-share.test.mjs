/**
 * Real-Zoe proof for income-share (ADR 0032 the curve+reserve+NAV module — the Phase-0 de-risk). Runs the worked
 * example to the cent, fuzzes the solvency invariant over a seeded random sequence, and proves Invariant 6
 * (mint ≥ NAV-parity → no mint→redeem drain). Runs in the coordinated Agoric image so @agoric/* resolve.
 *
 *   docker run --rm --entrypoint node \
 *     -v "<repo>/spikes/i-creator-investment:/usr/src/agoric-sdk/packages/zoe/src/contracts/i-spike" \
 *     -w /usr/src/agoric-sdk/packages/zoe/src/contracts/i-spike ghcr.io/agoric/agoric-sdk:dev income-share.test.mjs
 */
import '@agoric/zoe/tools/prepare-test-env.js';
import { E, Far } from '@endo/far';
import bundleSource from '@endo/bundle-source';
import { createRequire } from 'node:module';
import { makeIssuerKit, AmountMath, AssetKind } from '@agoric/ertp';
import { makeZoeKitForTest } from '@agoric/zoe/tools/setup-zoe.js';

const require = createRequire(import.meta.url);
const log = (...a) => console.log(...a);
let pass = 0, fail = 0;
const ok = (cond, label) => { if (cond) { pass++; log('  ✓', label); } else { fail++; log('  ✗', label); } };

const { zoeService: zoe } = makeZoeKitForTest();
const ist = makeIssuerKit('IST');
const istAmt = (v) => AmountMath.make(ist.brand, v);

const bundle = await bundleSource(require.resolve('./income-share.js'));
const installation = await E(zoe).install(bundle);

// a real "account" by address → a purse depositFacet (the creator + any lineage payees land here).
const purses = new Map();
const facetFor = (address) => { if (!purses.has(address)) purses.set(address, ist.issuer.makeEmptyPurse()); return purses.get(address).getDepositFacet(); };
const namesByAddress = Far('namesByAddress', { lookup: async (address, key) => { if (key !== 'depositFacet') throw Error(`unexpected ${key}`); return facetFor(address); } });
const purseBal = (address) => (purses.has(address) ? purses.get(address).getCurrentAmount().value : 0n);

async function startMarket(custom) {
  const { instance } = await E(zoe).startInstance(installation, harden({ Capital: ist.issuer }), harden(custom), harden({ namesByAddress }));
  const pf = await E(zoe).getPublicFacet(instance);
  const terms = await E(zoe).getTerms(instance);
  const sharesIssuer = terms.issuers.Shares, sharesBrand = terms.brands.Shares;
  const state = () => E(pf).getState();

  async function invest(q) {
    q = BigInt(q);
    const cost = await E(pf).quote(q);
    const inv = await E(pf).makeInvestInvitation();
    const seat = await E(zoe).offer(inv,
      harden({ give: { Capital: istAmt(cost) }, want: { Shares: AmountMath.make(sharesBrand, q) } }),
      harden({ Capital: ist.mint.mintPayment(istAmt(cost)) }));
    const result = await E(seat).getOfferResult();
    const sharesPayment = await E(seat).getPayout('Shares');
    return { cost, result, sharesPayment, q };
  }
  async function redeem(sharesPayment) {
    const amt = await E(sharesIssuer).getAmountOf(sharesPayment);
    const inv = await E(pf).makeRedeemInvitation();
    const seat = await E(zoe).offer(inv,
      harden({ give: { Shares: amt }, want: { Proceeds: AmountMath.makeEmpty(ist.brand) } }),
      harden({ Shares: sharesPayment }));
    const result = await E(seat).getOfferResult();
    const proceeds = (await E(ist.issuer).getAmountOf(await E(seat).getPayout('Proceeds'))).value;
    return { q: amt.value, result, proceeds };
  }
  async function routeIncome(amt) {
    amt = BigInt(amt);
    const inv = await E(pf).makeRouteIncomeInvitation();
    const seat = await E(zoe).offer(inv, harden({ give: { Income: istAmt(amt) } }), harden({ Income: ist.mint.mintPayment(istAmt(amt)) }));
    return E(seat).getOfferResult();
  }
  return { pf, state, invest, redeem, routeIncome };
}

const CREATOR = 'agoric1creator';
const P0 = 1_000_000n, K = 100_000n, RBP = 7000n; // p0=1 IST, k=0.1 IST, 70% reserve / 30% creator

// ───────────────────────────────────────────────────────────────────────── 1. the worked example (to the cent)
log('— income-share (real Zoe) —\n\n(1) the ADR 0032 worked example (p0=1, k=0.1, 70/30):');
{
  const m = await startMarket({ p0: P0, k: K, reserveBp: RBP, lineage: [], creatorAddress: CREATOR });
  const bob = await m.invest(10);
  let s = await m.state();
  ok(bob.cost === 14_500_000n, `Bob mints 10 early for 14.5 IST (got ${bob.cost})`);
  ok(s.reserve === 10_150_000n, `reserve = 10.15 IST (70%); NAV = 1.015 (got reserve ${s.reserve})`);
  ok(purseBal(CREATOR) === 4_350_000n, `creator received 4.35 IST working capital (got ${purseBal(CREATOR)})`);

  const carol = await m.invest(10);
  s = await m.state();
  ok(carol.cost === 24_500_000n, `Carol mints 10 later for 24.5 IST (got ${carol.cost})`);
  ok(s.reserve === 27_300_000n, `reserve = 27.3 IST; NAV = 1.365 — Carol's entry lifted Bob's floor (got ${s.reserve})`);

  await m.routeIncome(20_000_000n);
  s = await m.state();
  ok(s.reserve === 47_300_000n, `Alice earns 20 IST income → reserve 47.3; NAV = 2.365 (got ${s.reserve})`);

  const bobOut = await m.redeem(bob.sharesPayment);
  ok(bobOut.proceeds === 23_650_000n, `Bob redeems at 23.65 IST — profit on 14.5 paid (got ${bobOut.proceeds})`);
  const carolOut = await m.redeem(carol.sharesPayment);
  ok(carolOut.proceeds === 23_650_000n, `Carol redeems at 23.65 IST — ≈ breakeven on 24.5 paid (got ${carolOut.proceeds})`);
  s = await m.state();
  ok(s.reserve === 0n && s.supply === 0n, `all redeemed: reserve 0, supply 0 — solvent to the cent (got ${s.reserve}/${s.supply})`);
}

// ───────────────────────────────────────────────────────────────── 2. Invariant 6 — no mint→redeem drain
log('\n(2) Invariant 6 — after a large routeIncome, invest→redeem is never profitable:');
{
  const m = await startMarket({ p0: P0, k: K, reserveBp: RBP, lineage: [], creatorAddress: CREATOR });
  await m.invest(5);
  await m.routeIncome(500_000_000n); // shove NAV far above the curve
  const navMicro = await E(m.pf).navMicro();
  const buy = await m.invest(1);     // must be priced at the NAV-parity floor, not the cheap curve
  const sell = await m.redeem(buy.sharesPayment);
  log(`    NAV ≈ ${Number(navMicro) / 1e12} IST/share · invest(1) cost ${buy.cost} · redeem proceeds ${sell.proceeds}`);
  ok(sell.proceeds <= buy.cost, `round-trip not profitable (proceeds ${sell.proceeds} ≤ cost ${buy.cost})`);
}

// ───────────────────────────────────────────────────────── 3. solvency invariant — fuzzed op sequence
log('\n(3) solvency — reserve never negative + contract == model across a seeded random sequence:');
{
  const m = await startMarket({ p0: P0, k: K, reserveBp: RBP, lineage: [{ address: 'agoric1lineage', bp: 500n }], creatorAddress: CREATOR });
  let seed = 1234567n;
  const rand = () => { seed = (seed * 1103515245n + 12345n) & 0x7fffffffn; return Number(seed) / 0x7fffffff; };
  // mirror-model of (supply, reserve) — the contract must match it exactly (it uses the same integer arithmetic).
  let mSupply = 0n, mReserve = 0n;
  const holdings = []; // { payment, q }
  let drift = false, negative = false, steps = 0;
  for (let i = 0; i < 120; i++) {
    const r = rand();
    if (holdings.length === 0 || r < 0.45) {
      const q = BigInt(1 + Math.floor(rand() * 8));
      const before = await m.state();
      const { sharesPayment, cost } = await m.invest(q);
      const toReserve = (cost * RBP) / 10000n;
      mReserve = before.reserve + toReserve; mSupply = before.supply + q;
      holdings.push({ payment: sharesPayment, q });
    } else if (r < 0.75) {
      const h = holdings.splice(Math.floor(rand() * holdings.length), 1)[0];
      const before = await m.state();
      const proceeds = (h.q * before.reserve) / before.supply;
      const out = await m.redeem(h.payment);
      if (out.proceeds !== proceeds) drift = true;
      mReserve = before.reserve - proceeds; mSupply = before.supply - h.q;
    } else {
      const amt = BigInt(1 + Math.floor(rand() * 50_000_000));
      const before = await m.state();
      await m.routeIncome(amt);
      mReserve = before.reserve + amt; mSupply = before.supply;
    }
    const s = await m.state();
    if (s.reserve < 0n) negative = true;
    if (s.reserve !== mReserve || s.supply !== mSupply) drift = true;
    steps++;
  }
  ok(!negative, `reserve never went negative across ${steps} ops`);
  ok(!drift, 'contract state tracked the model exactly (supply + reserve) every step');
  // final: redeem everything → reserve drains to ≤ dust (flooring), proving full redeemability.
  let totalOut = 0n; const finalReserve = (await m.state()).reserve;
  for (const h of holdings) totalOut += (await m.redeem(h.payment)).proceeds;
  const end = await m.state();
  ok(totalOut <= finalReserve && end.reserve <= end.supply, `redeem-all returns ≤ reserve; residue ≤ dust (out ${totalOut} ≤ ${finalReserve}, left ${end.reserve})`);
}

log('\n' + (fail === 0
  ? `✓✓✓ income-share PROVEN (${pass} checks): the curve+reserve+NAV module is solvent by construction — the worked\n      example holds to the cent, Invariant 6 closes the mint→redeem drain, and the reserve never goes negative\n      across a fuzzed sequence of invest/redeem/income while tracking the model exactly. Phase-0 gate (A) GREEN.`
  : `✗ ${fail} of ${pass + fail} checks failed`));
process.exit(fail === 0 ? 0 : 1);
