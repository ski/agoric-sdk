/**
 * Real-Zoe proof for edition (ADR 0031 — a post mints as a numbered EDITION on the SAME curve+reserve+NAV module
 * as the creator share). Proves: numbered-copy provenance, the reserve/creator/lineage split (an actual remix
 * ancestor paid), NAV-floored buyback (not the nominal curve), Invariant 6, and solvency.
 *
 *   docker run --rm --entrypoint node \
 *     -v "<repo>/spikes/i-creator-investment:/usr/src/agoric-sdk/packages/zoe/src/contracts/i-spike" \
 *     -w /usr/src/agoric-sdk/packages/zoe/src/contracts/i-spike ghcr.io/agoric/agoric-sdk:dev edition.test.mjs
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
const bundle = await bundleSource(require.resolve('./edition.js'));
const installation = await E(zoe).install(bundle);

const purses = new Map();
const facetFor = (a) => { if (!purses.has(a)) purses.set(a, ist.issuer.makeEmptyPurse()); return purses.get(a).getDepositFacet(); };
const namesByAddress = Far('namesByAddress', { lookup: async (a, k) => { if (k !== 'depositFacet') throw Error(k); return facetFor(a); } });
const bal = (a) => (purses.has(a) ? purses.get(a).getCurrentAmount().value : 0n);

const POST = 'post:demo', CREATOR = 'agoric1creator', ANCESTOR = 'agoric1ancestor';
const { instance } = await E(zoe).startInstance(installation, harden({ Capital: ist.issuer }),
  harden({ postId: POST, p0: 1_000_000n, k: 100_000n, reserveBp: 7000n, lineage: [{ address: ANCESTOR, bp: 500n }], creatorAddress: CREATOR }),
  harden({ namesByAddress }));
const pf = await E(zoe).getPublicFacet(instance);
const terms = await E(zoe).getTerms(instance);
const editionIssuer = terms.issuers.Edition, editionBrand = terms.brands.Edition;
const state = () => E(pf).getState();

async function mint(count) {
  const cost = await E(pf).quote(count);
  const seat = await E(zoe).offer(await E(pf).makeMintInvitation(),
    harden({ give: { Capital: istAmt(cost) }, want: { Edition: AmountMath.makeEmpty(editionBrand, AssetKind.SET) } }),
    harden({ Capital: ist.mint.mintPayment(istAmt(cost)) }), harden({ count }));
  const result = await E(seat).getOfferResult();
  return { cost, result, payment: await E(seat).getPayout('Edition') };
}
async function buyback(payment) {
  const amt = await E(editionIssuer).getAmountOf(payment);
  const seat = await E(zoe).offer(await E(pf).makeBuybackInvitation(),
    harden({ give: { Edition: amt }, want: { Proceeds: AmountMath.makeEmpty(ist.brand) } }), harden({ Edition: payment }));
  const result = await E(seat).getOfferResult();
  return { result, proceeds: (await E(ist.issuer).getAmountOf(await E(seat).getPayout('Proceeds'))).value };
}
async function routeIncome(amt) {
  const seat = await E(zoe).offer(await E(pf).makeRouteIncomeInvitation(),
    harden({ give: { Income: istAmt(amt) } }), harden({ Income: ist.mint.mintPayment(istAmt(amt)) }));
  return E(seat).getOfferResult();
}
const serials = (elems) => elems.map((e) => e.n).sort((a, b) => a - b);
const allPost = (elems, p) => elems.every((e) => e.postId === p);

log('— edition (real Zoe, ADR 0031 — same module as the share) —\n');

log('(1) mint walks the curve, copies are numbered, the split pays creator + a remix ancestor:');
const bob = await mint(5);   // copies #0..4
let s = await state();
ok(bob.cost === 6_000_000n, `Bob mints 5 copies for 6 IST (Σ curve 0..4) (got ${bob.cost})`);
ok(JSON.stringify(serials(bob.result.minted)) === JSON.stringify([0, 1, 2, 3, 4]) && allPost(bob.result.minted, POST), 'minted copies are numbered #0..#4, all bound to the post (provenance)');
ok(s.reserve === 4_200_000n, `reserve = 4.2 IST (70%) (got ${s.reserve})`);
ok(bal(CREATOR) === 1_500_000n, `creator got 1.5 IST (25% after 5% lineage) (got ${bal(CREATOR)})`);
ok(bal(ANCESTOR) === 300_000n, `the remix ancestor got 0.3 IST (5% lineage cut) (got ${bal(ANCESTOR)})`);

const carol = await mint(3);  // copies #5..7
ok(JSON.stringify(serials(carol.result.minted)) === JSON.stringify([5, 6, 7]), 'next mint continues the serials #5..#7 (no collision)');

// peel individual copies off a multi-copy payment via a purse (this @agoric/ertp has no issuer.split).
const bobPurse = E(editionIssuer).makeEmptyPurse();
await E(bobPurse).deposit(bob.payment);   // bob holds #0..#4
const carolPurse = E(editionIssuer).makeEmptyPurse();
await E(carolPurse).deposit(carol.payment); // carol holds #5..#7

log('\n(2) income lifts NAV; buyback redeems at NAV, not the nominal curve:');
await routeIncome(10_000_000n);
s = await state();
const navBefore = Number(await E(pf).navMicro()) / 1e12;
const twoAmt = AmountMath.make(editionBrand, harden([{ postId: POST, n: 0 }, { postId: POST, n: 1 }]));
const twoCopies = await E(bobPurse).withdraw(twoAmt); // bob keeps #2,#3,#4
const back = await buyback(twoCopies);
ok(back.proceeds === (2n * s.reserve) / s.supply, `buyback paid 2 · NAV = ${back.proceeds} (NAV ≈ ${navBefore.toFixed(3)} IST), not the curve`);
const s2 = await state();
ok(s2.supply === 6n && s2.reserve === s.reserve - back.proceeds, `supply 8→6, reserve drawn down by exactly the proceeds (got ${s2.supply}/${s2.reserve})`);

log('\n(3) Invariant 6 — after a large routeIncome, mint→buyback is never profitable:');
await routeIncome(800_000_000n);
const buy = await mint(1);
const sell = await buyback(buy.payment);
ok(sell.proceeds <= buy.cost, `round-trip not profitable (proceeds ${sell.proceeds} ≤ cost ${buy.cost})`);

log('\n(4) solvency — reserve never negative; buy-back-all drains to ≤ dust:');
{
  let neg = false;
  const bobLeft = await E(bobPurse).withdraw(await E(bobPurse).getCurrentAmount());   // #2,#3,#4
  await buyback(bobLeft); if ((await state()).reserve < 0n) neg = true;
  const carolAll = await E(carolPurse).withdraw(await E(carolPurse).getCurrentAmount()); // #5,#6,#7
  await buyback(carolAll); if ((await state()).reserve < 0n) neg = true;
  const end = await state();
  ok(!neg, 'reserve never went negative across the buybacks');
  ok(end.supply === 0n && end.reserve <= end.supply + 1n, `all copies bought back: supply 0, reserve ≤ dust (got ${end.supply}/${end.reserve})`);
}

log('\n' + (fail === 0
  ? `✓✓✓ edition PROVEN (${pass} checks): a post mints as a NUMBERED edition on the SAME curve+reserve+NAV module\n      as the creator share (one curve-math.js). Provenance holds, the split pays the creator + a real remix\n      ancestor, buyback redeems at NAV (not the curve), Invariant 6 holds, and the reserve stays solvent.`
  : `✗ ${fail} of ${pass + fail} checks failed`));
process.exit(fail === 0 ? 0 : 1);
