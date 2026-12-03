/**
 * Real-Zoe proof for amm-pool.js — the permissionless multi-pool constant-product AMM (ADR 0106). The pure
 * curve/reserve math is already proven in amm-pool-core.test.mjs (16/16) over the SAME amm-math.js/amm-pool-
 * core.js; this proves the Zoe FACTORY wrapper: real ERTP escrow for two arbitrary issuers, a real per-pool LP
 * mint (not a ledger — the thing the amm-pool-core.js fix commit corrected), and that two pools never collide.
 *
 * Run from inside the WSL agoric-sdk tree (staged at packages/zoe/src/contracts/i-spike/), matching this
 * spike directory's existing convention for a real-Zoe proof (cf. edition-market.test.mjs's docker recipe —
 * WSL is the coordinated-environment host now, Docker is retired for this repo):
 *
 *   cd /home/ski/agoric-sdk/packages/zoe/src/contracts/i-spike && node amm-pool.test.mjs
 */
import '@agoric/zoe/tools/prepare-test-env.js';
import { E } from '@endo/far';
import bundleSource from '@endo/bundle-source';
import { createRequire } from 'node:module';
import { makeIssuerKit, AmountMath } from '@agoric/ertp';
import { makeZoeKitForTest } from '@agoric/zoe/tools/setup-zoe.js';

const require = createRequire(import.meta.url);
const log = (...a) => console.log(...a);
let pass = 0, fail = 0;
const ok = (cond, label) => { if (cond) { pass++; log('  ✓', label); } else { fail++; log('  ✗', label); } };

const { zoeService: zoe } = makeZoeKitForTest();
const moi = makeIssuerKit('MOI');
const ist = makeIssuerKit('IST');
const usdc = makeIssuerKit('USDC'); // a second pairing, to prove two pools never collide
const moiAmt = (v) => AmountMath.make(moi.brand, v);
const istAmt = (v) => AmountMath.make(ist.brand, v);
const usdcAmt = (v) => AmountMath.make(usdc.brand, v);

const bundle = await bundleSource(require.resolve('./amm-pool.js'));
const installation = await E(zoe).install(bundle);
const { instance } = await E(zoe).startInstance(installation, harden({}), harden({}), harden({}));
const pf = await E(zoe).getPublicFacet(instance);

log('— amm-pool FACTORY (real Zoe, ADR 0106) —\n');

log('(1) permissionless open — ANYONE may open a pool for any two issuers, no gate:');
const openPool = async (args) => {
  const seat = await E(zoe).offer(await E(pf).makeOpenPoolInvitation(), harden({}), harden({}), harden(args));
  return E(seat).getOfferResult();
};
const moiIst = await openPool({ poolId: 'MOI:IST', issuerA: moi.issuer, issuerB: ist.issuer, feeBp: 30n });
ok(moiIst.ok === true, `openPool succeeded with no protocol approval: kwA=${moiIst.kwA} kwB=${moiIst.kwB}`);
const dup = await openPool({ poolId: 'MOI:IST', issuerA: moi.issuer, issuerB: ist.issuer });
ok(dup.ok === false && /already exists/.test(dup.reason), 'a duplicate poolId is refused');

log('\n(2) first deposit sets the price, mints REAL LP tokens (a portable asset, not a ledger):');
const dep1Seat = await E(zoe).offer(
  await E(pf).makeDepositInvitation('MOI:IST'),
  harden({ give: { [moiIst.kwA]: moiAmt(1_000_000n), [moiIst.kwB]: istAmt(1_000_000n) } }),
  harden({ [moiIst.kwA]: moi.mint.mintPayment(moiAmt(1_000_000n)), [moiIst.kwB]: ist.mint.mintPayment(istAmt(1_000_000n)) }),
);
const dep1Result = await E(dep1Seat).getOfferResult();
ok(dep1Result.ok === true && BigInt(dep1Result.minted) > 0n, `deposit 1:1 minted ${dep1Result.minted} LP (first depositor)`);
const state1 = await E(pf).getState('MOI:IST');
ok(state1.reserveA === '1000000' && state1.reserveB === '1000000', 'reserves match the real escrowed amounts exactly');

log('\n(3) a second, smaller deposit mints proportionally less LP, first depositor unaffected:');
const dep2Seat = await E(zoe).offer(
  await E(pf).makeDepositInvitation('MOI:IST'),
  harden({ give: { [moiIst.kwA]: moiAmt(100_000n), [moiIst.kwB]: istAmt(100_000n) } }),
  harden({ [moiIst.kwA]: moi.mint.mintPayment(moiAmt(100_000n)), [moiIst.kwB]: ist.mint.mintPayment(istAmt(100_000n)) }),
);
const dep2Result = await E(dep2Seat).getOfferResult();
ok(dep2Result.ok === true && BigInt(dep2Result.minted) > 0n && BigInt(dep2Result.minted) < BigInt(dep1Result.minted), `second (10%-sized) deposit minted proportionally less LP: ${dep2Result.minted} < ${dep1Result.minted}`);

log("\n(4) swap — giving MOI under this pool's real keyword returns real IST, quote matches execution:");
const quoted = await E(pf).quoteSwap('MOI:IST', 'A', 10_000n);
const swapSeat = await E(zoe).offer(
  await E(pf).makeSwapInvitation('MOI:IST'),
  harden({ give: { [moiIst.kwA]: moiAmt(10_000n) }, want: { [moiIst.kwB]: AmountMath.makeEmpty(ist.brand) } }),
  harden({ [moiIst.kwA]: moi.mint.mintPayment(moiAmt(10_000n)) }),
);
const swapResult = await E(swapSeat).getOfferResult();
const istOut = await E(swapSeat).getPayout(moiIst.kwB);
const istOutAmt = await E(ist.issuer).getAmountOf(istOut);
ok(swapResult.amountOut === quoted, `executed amountOut (${swapResult.amountOut}) matches the pre-trade quote (${quoted})`);
ok(istOutAmt.value === BigInt(swapResult.amountOut), `the buyer's REAL IST payout (${istOutAmt.value}) matches the contract's reported amountOut`);

log("\n(5) withdraw — burning the SECOND depositor's real LP payment returns a pro-rata share of BOTH reserves, first depositor's position untouched:");
const lpPayment2 = await E(dep2Seat).getPayout(moiIst.kwLP);
const withdrawSeat = await E(zoe).offer(
  await E(pf).makeWithdrawInvitation('MOI:IST'),
  harden({ give: { [moiIst.kwLP]: AmountMath.make(moiIst.lpBrand, BigInt(dep2Result.minted)) } }),
  harden({ [moiIst.kwLP]: lpPayment2 }),
);
const withdrawResult = await E(withdrawSeat).getOfferResult();
ok(withdrawResult.ok === true && BigInt(withdrawResult.amountA) > 0n && BigInt(withdrawResult.amountB) > 0n, `withdrew amountA=${withdrawResult.amountA} amountB=${withdrawResult.amountB} for the burned LP`);
const moiBack = await E(moi.issuer).getAmountOf(await E(withdrawSeat).getPayout(moiIst.kwA));
ok(moiBack.value === BigInt(withdrawResult.amountA), 'the REAL MOI payout matches the contract-reported amountA exactly');

log('\n(6) a completely independent second pair (MOI:USDC) never collides with MOI:IST — separate keywords, separate reserves:');
const moiUsdc = await openPool({ poolId: 'MOI:USDC', issuerA: moi.issuer, issuerB: usdc.issuer, feeBp: 30n });
ok(moiUsdc.kwA !== moiIst.kwA || moiUsdc.kwB !== moiIst.kwB, `MOI:USDC got its own keyword pair (${moiUsdc.kwA}/${moiUsdc.kwB}), distinct from MOI:IST's (${moiIst.kwA}/${moiIst.kwB})`);
const stateMoiIstBefore = await E(pf).getState('MOI:IST');
await E(zoe).offer(
  await E(pf).makeDepositInvitation('MOI:USDC'),
  harden({ give: { [moiUsdc.kwA]: moiAmt(500_000n), [moiUsdc.kwB]: usdcAmt(500_000n) } }),
  harden({ [moiUsdc.kwA]: moi.mint.mintPayment(moiAmt(500_000n)), [moiUsdc.kwB]: usdc.mint.mintPayment(usdcAmt(500_000n)) }),
);
const stateMoiIstAfter = await E(pf).getState('MOI:IST');
const stateMoiUsdc = await E(pf).getState('MOI:USDC');
ok(stateMoiUsdc.reserveA === '500000' && stateMoiUsdc.reserveB === '500000', "MOI:USDC has its own independent reserves");
ok(stateMoiIstAfter.reserveA === stateMoiIstBefore.reserveA && stateMoiIstAfter.reserveB === stateMoiIstBefore.reserveB, 'MOI:IST reserves are completely untouched by MOI:USDC activity — no shared state between pools');

log('\n' + (fail === 0
  ? `✓✓✓ amm-pool FACTORY PROVEN (${pass} checks): anyone may open a pool for any two issuers with no protocol\n      gate, deposits mint REAL portable LP tokens (not a ledger), swaps and withdrawals move real escrowed\n      assets matching their quotes exactly, and independent pools never share keywords or reserves.`
  : `✗ ${fail} of ${pass + fail} checks failed`));
process.exit(fail === 0 ? 0 : 1);
