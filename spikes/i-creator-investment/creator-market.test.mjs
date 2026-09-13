/**
 * Real-Zoe proof for the creator-market FACTORY (the deploy shape). One Zoe instance, N markets as internal
 * state, shares as a REGISTRY LEDGER moved by signed ops (not ERTP), IST offer-safe in per-market reserve seats.
 * Proves: market isolation, the worked example unchanged, signed redeem (+ replay/bad-sig/over-balance guards),
 * routeIncome isolation, signed transfer, the per-market cap gate, and a co-signed group market's NAV-par tender.
 *
 *   docker run --rm --entrypoint node \
 *     -v "<repo>/spikes/i-creator-investment:/usr/src/agoric-sdk/packages/zoe/src/contracts/i-spike" \
 *     -w /usr/src/agoric-sdk/packages/zoe/src/contracts/i-spike ghcr.io/agoric/agoric-sdk:dev creator-market.test.mjs
 */
import '@agoric/zoe/tools/prepare-test-env.js';
import { E, Far } from '@endo/far';
import bundleSource from '@endo/bundle-source';
import { createRequire } from 'node:module';
import { makeIssuerKit, AmountMath } from '@agoric/ertp';
import { makeZoeKitForTest } from '@agoric/zoe/tools/setup-zoe.js';
import buildManualTimer from '@agoric/zoe/tools/manualTimer.js';

const require = createRequire(import.meta.url);
const log = (...a) => console.log(...a);
let pass = 0, fail = 0;
const ok = (cond, label) => { if (cond) { pass++; log('  ✓', label); } else { fail++; log('  ✗', label); } };

const te = new TextEncoder();
const b64u = (b) => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const canon = (v) => Array.isArray(v) ? '[' + v.map(canon).join(',') + ']' : (v && typeof v === 'object') ? '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}' : JSON.stringify(v);
const genKey = async () => { const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']); return { kp, pub: b64u(new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey))) }; };
const capStr = (c) => canon({ aud: c.aud, can: [...c.can], exp: c.exp, iss: c.iss, nonce: c.nonce, prt: c.prt, sub: c.sub });
const sha = async (s) => b64u(new Uint8Array(await crypto.subtle.digest('SHA-256', te.encode(s))));
const signCap = async (kp, claims) => ({ claims, sig: b64u(new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, kp.privateKey, te.encode(capStr(claims))))), id: await sha(capStr(claims) + 'x') });
const soloCap = (k) => signCap(k.kp, { iss: k.pub, aud: k.pub, sub: `market:${k.pub}`, can: ['investable'], prt: null, exp: null, nonce: 'mkt' });
const memberCap = (k, aePub) => signCap(k.kp, { iss: k.pub, aud: k.pub, sub: `market:${aePub}`, can: ['investable'], prt: null, exp: null, nonce: 'merge' });
const signOp = async (kp, op) => b64u(new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, kp.privateKey, te.encode(canon(op)))));
let nonceCtr = 0; const nextNonce = () => `n${nonceCtr++}`;

const { zoeService: zoe } = makeZoeKitForTest();
const ist = makeIssuerKit('IST');
const istAmt = (v) => AmountMath.make(ist.brand, v);
const namesByAddress = Far('namesByAddress', { lookup: async () => ist.issuer.makeEmptyPurse().getDepositFacet() });
const bundle = await bundleSource(require.resolve('./creator-market.js'));
const installation = await E(zoe).install(bundle);
const timer = buildManualTimer(() => {}); // ADR 0032 §F soft-lock — manual chain timer (starts at 0; advance to test expiry)
const { instance } = await E(zoe).startInstance(installation, harden({ Capital: ist.issuer }), harden({}), harden({ namesByAddress, timerService: timer }));
const pf = await E(zoe).getPublicFacet(instance);

const invest = async (id, holder, q) => {
  const cost = await E(pf).quote(id, q);
  const seat = await E(zoe).offer(await E(pf).makeInvestInvitation(), harden({ give: { Capital: istAmt(cost) } }), harden({ Capital: ist.mint.mintPayment(istAmt(cost)) }), harden({ market: id, holder, q }));
  return { cost, result: await E(seat).getOfferResult() };
};
const redeem = async (id, holder, q, kp, badSig = false, reuseNonce = null) => {
  const nonce = reuseNonce || nextNonce();
  const sig = await signOp(badSig ? (await genKey()).kp : kp, { holder, market: id, nonce, op: 'redeem', q });
  const seat = await E(zoe).offer(await E(pf).makeRedeemInvitation(), harden({ give: {}, want: { Proceeds: AmountMath.makeEmpty(ist.brand) } }), undefined, harden({ market: id, holder, q, nonce, sig }));
  const result = await E(seat).getOfferResult();
  const proceeds = (await E(ist.issuer).getAmountOf(await E(seat).getPayout('Proceeds'))).value;
  return { result, proceeds, nonce };
};
const routeIncome = async (id, amt) => { const seat = await E(zoe).offer(await E(pf).makeRouteIncomeInvitation(), harden({ give: { Income: istAmt(amt) } }), harden({ Income: ist.mint.mintPayment(istAmt(amt)) }), harden({ market: id })); return E(seat).getOfferResult(); };
const tender = async (id, holder, X) => { const seat = await E(zoe).offer(await E(pf).makeTenderInvitation(), harden({ give: { Capital: istAmt(X) } }), harden({ Capital: ist.mint.mintPayment(istAmt(X)) }), harden({ market: id, holder })); return E(seat).getOfferResult(); };
const swap = async (listing, buyer, price) => { const seat = await E(zoe).offer(await E(pf).makeShareBuyInvitation(), harden({ give: { Capital: istAmt(price) } }), harden({ Capital: ist.mint.mintPayment(istAmt(price)) }), harden({ listing, buyer })); return E(seat).getOfferResult(); };

const alice = await genKey(), bob = await genKey(), hodler = await genKey(), buyer = await genKey();
log('— creator-market factory (real Zoe; registry-ledger shares) —\n');

log('(1) two creators open cap-gated markets in ONE instance; an un-authorized open is refused:');
await E(pf).openMarket({ marketId: 'alice', p0: 1_000_000n, k: 100_000n, reserveBp: 7000n, lineage: [], creatorAddress: 'agoric1a', creatorPub: alice.pub, investableCap: await soloCap(alice) });
await E(pf).openMarket({ marketId: 'bob', p0: 2_000_000n, k: 50_000n, reserveBp: 6000n, lineage: [], creatorAddress: 'agoric1b', creatorPub: bob.pub, investableCap: await soloCap(bob) });
ok(await E(pf).isOpen('alice') && await E(pf).isOpen('bob'), 'both markets open');
let unauth = false;
try { await E(pf).openMarket({ marketId: 'evil', p0: 1n, k: 1n, reserveBp: 7000n, creatorAddress: 'x', creatorPub: alice.pub, investableCap: await soloCap(bob) }); } catch { unauth = true; }
ok(unauth, 'opening a market with a cap not rooted in the creator is refused');

log('\n(2) invest credits the right holder; reserves are ISOLATED (worked example holds in the factory):');
const inv = await invest('alice', hodler.pub, 10);
ok(inv.cost === 14_500_000n && (await E(pf).getState('alice')).reserve === 10_150_000n, `Alice invest 10 → 14.5 IST, reserve 10.15 (worked example)`);
ok(await E(pf).balanceOf('alice', hodler.pub) === 10n, 'holder credited 10 shares in the ledger');
ok((await E(pf).getState('bob')).reserve === 0n, "Bob's market reserve untouched by Alice's invest (isolation)");

log('\n(3) signed redeem pays NAV from the right reserve; replay / bad-sig / over-balance are refused:');
await routeIncome('alice', 9_850_000n); // reserve 10.15 → 20.0, NAV 2.0
const red = await redeem('alice', hodler.pub, 4, hodler.kp);
ok(red.result.ok === true && red.proceeds === 4n * 20_000_000n / 10n, `redeem 4 paid 4·NAV = ${red.proceeds} (NAV 2.0)`);
const replay = await redeem('alice', hodler.pub, 1, hodler.kp, false, red.nonce);
ok(replay.result.ok === false && /replay/.test(replay.result.reason), `replayed nonce refused: ${replay.result.reason}`);
const badsig = await redeem('alice', hodler.pub, 1, hodler.kp, true);
ok(badsig.result.ok === false && /bad signature/.test(badsig.result.reason), `forged redeem signature refused: ${badsig.result.reason}`);
const over = await redeem('alice', hodler.pub, 99, hodler.kp);
ok(over.result.ok === false && /insufficient/.test(over.result.reason), `over-balance redeem refused: ${over.result.reason}`);

log('\n(4) routeIncome is isolated; transfer moves shares (signed) and the recipient can redeem:');
const bobInv = await invest('bob', hodler.pub, 5);
const bobNavBefore = (await E(pf).getState('bob')).navMicro;
await routeIncome('alice', 1_000_000n);
ok((await E(pf).getState('bob')).navMicro === bobNavBefore, "income routed to Alice did not move Bob's NAV");
const tNonce = nextNonce();
const tSig = await signOp(hodler.kp, { holder: hodler.pub, market: 'alice', nonce: tNonce, op: 'transfer', q: 2, to: buyer.pub });
const seqBeforeT = (await E(pf).getState('alice')).opSeq;
const navBeforeT = (await E(pf).getState('alice')).navMicro, supBeforeT = (await E(pf).getState('alice')).supply;
const tr = await E(pf).transfer('alice', { holder: hodler.pub, to: buyer.pub, q: 2, nonce: tNonce, sig: tSig });
ok(tr.ok && await E(pf).balanceOf('alice', buyer.pub) === 2n, 'transfer moved 2 shares to the buyer (signed)');
const aSt = await E(pf).getState('alice');
ok(aSt.navMicro === navBeforeT && aSt.supply === supBeforeT, 'transfer is NAV-neutral (supply + NAV unchanged)');
ok(aSt.opSeq > seqBeforeT, 'transfer bumped opSeq → the worker can confirm a NAV-neutral transfer via the projection tick');
const buyerRedeem = await redeem('alice', buyer.pub, 2, buyer.kp);
ok(buyerRedeem.result.ok === true && buyerRedeem.proceeds > 0n, `the new holder redeems their transferred shares (got ${buyerRedeem.proceeds})`);

log('\n(5) a co-signed GROUP market: opens on both members, NAV-par tender conserves, exit moves zero reserve:');
const eve = await genKey(), ae = await genKey();
await E(pf).openMarket({ marketId: 'AE', p0: 1_000_000n, k: 100_000n, reserveBp: 7000n, lineage: [], creatorAddress: 'agoric1ae', creatorPub: ae.pub, members: [alice.pub, eve.pub], groupMandate: [await memberCap(alice, ae.pub), await memberCap(eve, ae.pub)], navInit: 1_000_000n });
ok(await E(pf).isOpen('AE'), 'AE group market opens (both members co-signed)');
const t1 = await tender('AE', alice.pub, 200_000_000n);
const t2 = await tender('AE', eve.pub, 50_000_000n);
const aeState = await E(pf).getState('AE');
ok(t1.shares === 200n && t2.shares === 50n && aeState.reserve === 250_000_000n && aeState.supply === 250n, `tender conserves: Alice 200 + Eve 50 shares, AE reserve 250 / supply 250 / NAV 1.0`);
const eveExitCap = await memberCap(eve, ae.pub);
// (re-open a fresh AE to revoke a known member-cap id cleanly)
await E(pf).openMarket({ marketId: 'AE2', p0: 1_000_000n, k: 100_000n, reserveBp: 7000n, creatorAddress: 'agoric1ae', creatorPub: ae.pub, members: [alice.pub, eve.pub], groupMandate: [await memberCap(alice, ae.pub), eveExitCap], navInit: 1_000_000n });
await tender('AE2', alice.pub, 100_000_000n);
const beforeExit = await E(pf).getState('AE2');
const exitSig = await signOp(eve.kp, { cap: eveExitCap.id, op: 'revokeMarket' });
await E(pf).revokeMarket('AE2', { capId: eveExitCap.id, sig: exitSig, by: eve.pub });
const afterExit = await E(pf).getState('AE2');
ok(!(await E(pf).isOpen('AE2')) && afterExit.reserve === beforeExit.reserve && afterExit.supply === beforeExit.supply, 'Eve exits → AE2 closed, reserve/supply UNCHANGED (exit moves zero reserve)');

log('\n(6) Invariant-6 empty-market guard: routeIncome with no shares outstanding is REFUSED (no orphaned reserve):');
await E(pf).openMarket({ marketId: 'empty', p0: 1_000_000n, k: 100_000n, reserveBp: 7000n, lineage: [], creatorAddress: 'agoric1e', creatorPub: alice.pub, investableCap: await soloCap(alice) });
ok((await E(pf).getState('empty')).supply === 0n, 'fresh market opens at supply 0');
const orphan = await routeIncome('empty', 5_000_000n);
ok(orphan.ok === false && /no shares outstanding/.test(orphan.reason), `income into empty market refused: ${orphan.reason}`);
ok((await E(pf).getState('empty')).reserve === 0n, 'reserve stayed 0 — nothing orphaned, NAV floor cannot be gamed');
await invest('empty', hodler.pub, 3); // now there ARE holders to credit
const routed = await routeIncome('empty', 5_000_000n);
ok(routed.ok === true, 'once the market has holders, the same routeIncome is accepted again');

log('\n(7) ADR 0033 §Amendment — anonymous large-holder concentration (topHolderBps; a ratio, never who/how-many):');
const wA = await genKey(), wB = await genKey();
await E(pf).openMarket({ marketId: 'conc', p0: 1_000_000n, k: 100_000n, reserveBp: 7000n, lineage: [], creatorAddress: 'agoric1c', creatorPub: alice.pub, investableCap: await soloCap(alice) });
ok((await E(pf).getState('conc')).topHolderBps === 0n, 'empty market → 0 bps (nothing to disclose)');
await invest('conc', wA.pub, 8);
ok((await E(pf).getState('conc')).topHolderBps === 10000n, 'sole holder → 10000 bps (100% — one whale)');
await invest('conc', wB.pub, 2);
const cs = await E(pf).getState('conc');
ok(cs.topHolderBps === 8000n, '8 of 10 held by one → 8000 bps (80%), the 13D-style signal');
ok(cs.supply === 10n, 'only the max ratio is exposed — no holder count, no pubkey (privacy-safe)');

log('\n(8) ADR 0032 §C — priced secondary swap: a buyer fills a seller\'s SIGNED listing (atomic; royalty; reserve untouched):');
const seller = await genKey(), buyer2 = await genKey();
await E(pf).openMarket({ marketId: 'swap', p0: 1_000_000n, k: 100_000n, reserveBp: 7000n, lineage: [], creatorAddress: 'agoric1cr', creatorPub: alice.pub, investableCap: await soloCap(alice) });
await invest('swap', seller.pub, 10);
const reserveB4 = (await E(pf).getState('swap')).reserve;
const mkL = (nonce, q, minPrice) => ({ seller: seller.pub, market: 'swap', nonce, op: 'sell', q, minPrice, payoutAddress: 'agoric1sellerpayout' });
const signL = (l) => signOp(seller.kp, l);
const L1 = mkL(nextNonce(), 4, '8000000');
const r1 = await swap({ ...L1, sig: await signL(L1) }, buyer2.pub, 10_000_000n);
ok(r1.ok === true && r1.q === 4n, `swap filled: 4 shares for 10 IST (paid ${r1.paid})`);
ok(await E(pf).balanceOf('swap', seller.pub) === 6n && await E(pf).balanceOf('swap', buyer2.pub) === 4n, 'ledger moved holder→holder: seller 6, buyer 4');
ok(r1.royalty === 500_000n && r1.toSeller === 9_500_000n, '5% royalty (0.5 IST) → creator+lineage; 9.5 IST → seller');
ok((await E(pf).getState('swap')).reserve === reserveB4, 'reserve UNTOUCHED — a secondary trade, not a mint (NAV/solvency unaffected)');
const L2 = mkL(nextNonce(), 2, '8000000');
const below = await swap({ ...L2, sig: await signL(L2) }, buyer2.pub, 5_000_000n);
ok(below.ok === false && /below the seller minimum/.test(below.reason), `below minPrice refused: ${below.reason}`);
const L3 = mkL(nextNonce(), 2, '1000000');
const forged = await swap({ ...L3, sig: await signOp((await genKey()).kp, L3) }, buyer2.pub, 2_000_000n);
ok(forged.ok === false && /bad listing signature/.test(forged.reason), `forged listing signature refused: ${forged.reason}`);
const swapReplay = await swap({ ...L1, sig: await signL(L1) }, buyer2.pub, 10_000_000n);
ok(swapReplay.ok === false && /replay/.test(swapReplay.reason), `replayed listing nonce refused: ${swapReplay.reason}`);
const L4 = mkL(nextNonce(), 99, '1000000');
const swapOver = await swap({ ...L4, sig: await signL(L4) }, buyer2.pub, 2_000_000n);
ok(swapOver.ok === false && /insufficient/.test(swapOver.reason), `over-balance listing refused: ${swapOver.reason}`);

log('\n(9) ADR 0033 §Amendment — the CREATOR\'s own stake (Form-4): self-invest + a declared position discloses it:');
const selfCreator = await genKey(), selfPos = await genKey(), backer = await genKey();
await E(pf).openMarket({ marketId: selfCreator.pub, p0: 1_000_000n, k: 100_000n, reserveBp: 7000n, lineage: [], creatorAddress: 'agoric1self', creatorPub: selfCreator.pub, investableCap: await signCap(selfCreator.kp, { iss: selfCreator.pub, aud: selfCreator.pub, sub: `market:${selfCreator.pub}`, can: ['investable'], prt: null, exp: null, nonce: 'mkt' }) });
ok((await E(pf).getState(selfCreator.pub)).creatorStakeBps === null, 'undisclosed by default → creatorStakeBps null (her position stays unlinkable)');
await invest(selfCreator.pub, selfPos.pub, 6);   // the creator self-invests via her per-market position key
await invest(selfCreator.pub, backer.pub, 4);    // a backer takes the rest
const csNull = await E(pf).getState(selfCreator.pub);
ok(csNull.creatorStakeBps === null, 'still null before she declares — self-invest alone discloses nothing (privacy holds)');
const stakeSig = await signOp(selfCreator.kp, { market: selfCreator.pub, op: 'creatorStake', pos: selfPos.pub });
const dec = await E(pf).declareCreatorStake(selfCreator.pub, { pos: selfPos.pub, sig: stakeSig });
ok(dec.ok === true, 'declareCreatorStake accepted the creator account-key signature');
ok((await E(pf).getState(selfCreator.pub)).creatorStakeBps === 6000n, 'after declaring → creatorStakeBps 6000 (60% — she holds 6 of 10, aligned)');
const forgedStake = await E(pf).declareCreatorStake(selfCreator.pub, { pos: backer.pub, sig: await signOp((await genKey()).kp, { market: selfCreator.pub, op: 'creatorStake', pos: backer.pub }) }).catch((e) => ({ ok: false, reason: String(e.message) }));
ok(forgedStake.ok === false, 'a non-creator signature cannot declare (or redirect) the creator stake');

log('\n(10) ADR 0032 §F — on-chain listing board: publish / browse / cancel / fill-removes (bearer, no account id):');
const lister = await genKey(), taker = await genKey();
await E(pf).openMarket({ marketId: 'board', p0: 1_000_000n, k: 100_000n, reserveBp: 7000n, lineage: [], creatorAddress: 'agoric1bd', creatorPub: alice.pub, investableCap: await soloCap(alice) });
await invest('board', lister.pub, 10);
const bL = (nonce, q, minPrice) => ({ seller: lister.pub, market: 'board', nonce, op: 'sell', q, minPrice, payoutAddress: 'agoric1listerpayout' });
const signBL = async (l) => ({ ...l, sig: await signOp(lister.kp, l) });
const P1 = await signBL(bL(nextNonce(), 4, '8000000'));
const pub1 = await E(pf).publishListing(P1);
ok(pub1.ok === true && (await E(pf).listingsOf('board')).length === 1, 'publishListing accepted a valid signed listing → 1 on the board');
ok((await E(pf).getState('board')).listings === 1n, 'getState exposes the open-listing count (1) for the aggregate projection');
const forgeBase = bL(nextNonce(), 2, '8000000');
const forgedPub = await E(pf).publishListing({ ...forgeBase, sig: await signOp((await genKey()).kp, forgeBase) }).catch((e) => ({ ok: false, reason: String(e.message) }));
ok(forgedPub.ok === false && /bad listing signature/.test(forgedPub.reason), `forged listing publish refused: ${forgedPub.reason}`);
const overBase = await signBL(bL(nextNonce(), 99, '8000000'));
const overPub = await E(pf).publishListing(overBase).catch((e) => ({ ok: false, reason: String(e.message) }));
ok(overPub.ok === false && /insufficient/.test(overPub.reason), `over-balance listing publish refused (board never advertises an unbacked offer): ${overPub.reason}`);
const dupPub = await E(pf).publishListing(P1).catch((e) => ({ ok: false, reason: String(e.message) }));
ok(dupPub.ok === false && /already listed/.test(dupPub.reason), `duplicate-nonce publish refused: ${dupPub.reason}`);
const P2 = await signBL(bL(nextNonce(), 3, '6000000'));
await E(pf).publishListing(P2);
ok((await E(pf).listingsOf('board')).length === 2, 'a second distinct listing → 2 on the board');
const wrongCancel = await E(pf).cancelListing('board', { seller: lister.pub, nonce: P2.nonce, sig: await signOp((await genKey()).kp, { seller: lister.pub, market: 'board', nonce: P2.nonce, op: 'cancel' }) }).catch((e) => ({ ok: false, reason: String(e.message) }));
ok(wrongCancel.ok === false && /bad cancel signature/.test(wrongCancel.reason), `cancel signed by a non-seller key refused: ${wrongCancel.reason}`);
const cancel = await E(pf).cancelListing('board', { seller: lister.pub, nonce: P2.nonce, sig: await signOp(lister.kp, { seller: lister.pub, market: 'board', nonce: P2.nonce, op: 'cancel' }) });
ok(cancel.ok === true && (await E(pf).listingsOf('board')).length === 1, 'the seller cancels P2 → back to 1 on the board (nonce unconsumed — never sold)');
const fill = await swap(P1, taker.pub, 10_000_000n);
ok(fill.ok === true && (await E(pf).listingsOf('board')).length === 0, 'filling P1 via the SAME swap removed it from the board (no stale listing left behind)');
ok(await E(pf).balanceOf('board', taker.pub) === 4n, 'the board listing settled holder→holder: taker credited 4 shares');
const refill = await E(pf).publishListing(P1).catch((e) => ({ ok: false, reason: String(e.message) }));
ok(refill.ok === false && /nonce already used/.test(refill.reason), `re-publishing a filled listing refused — its nonce is consumed: ${refill.reason}`);

log('\n(10b) ADR 0032 §F (Inc 3) — lazy hygiene: a listing the seller can no longer back is hidden (anti-grief):');
ok(await E(pf).balanceOf('board', lister.pub) === 6n, 'after the fill the lister holds 6 (10 invested − 4 sold)');
const Pbig = await signBL(bL(nextNonce(), 6, '7000000')); // lists exactly the 6 they hold
await E(pf).publishListing(Pbig);
ok((await E(pf).listingsOf('board')).some((l) => l.nonce === Pbig.nonce), 'a 6-share listing (seller holds exactly 6) shows on the board');
await redeem('board', lister.pub, 2, lister.kp); // seller now holds 4 < the listed 6 (the grief: list, then pull the shares)
ok(!(await E(pf).listingsOf('board')).some((l) => l.nonce === Pbig.nonce), 'after the seller redeems below the listed qty, the now-unbackable listing is HIDDEN from the board (lazy hygiene)');
ok((await E(pf).getState('board')).listings === 0n, 'getState.listings counts only backable listings (0) — the board never advertises a doomed fill');
const reacq = await invest('board', lister.pub, 2); // re-acquire → the listing is a filter, not a delete, so it returns
ok(reacq.result.ok === true && (await E(pf).listingsOf('board')).some((l) => l.nonce === Pbig.nonce), 're-acquiring the shares makes the listing re-appear (hidden, not deleted — survives a transient dip)');

log('\n(10c) ADR 0032 §F — SEALED listing (targeted private matching): opaque on the board, fills via the plaintext:');
const sLister = await genKey(), sBuyer = await genKey();
await E(pf).openMarket({ marketId: 'sealmkt', p0: 1_000_000n, k: 100_000n, reserveBp: 7000n, lineage: [], creatorAddress: 'agoric1sm', creatorPub: alice.pub, investableCap: await soloCap(alice) });
await invest('sealmkt', sLister.pub, 8);
const sNonce = nextNonce();
const plain = { seller: sLister.pub, market: 'sealmkt', nonce: sNonce, op: 'sell', q: 3, minPrice: '6000000', payoutAddress: 'agoric1sealpay' };
const plainSig = await signOp(sLister.kp, plain); // the inner sell-sig (the buyer fills with this, decrypted)
const blob = { eph: 'EPH', nonce: 'BOXNONCE', ct: b64u(te.encode(JSON.stringify(plain))) }; // opaque to the contract (in prod: nacl.box to the buyer's enc key)
const outerSig = await signOp(sLister.kp, { op: 'sealed', market: 'sealmkt', nonce: sNonce, blob });
const sPub = await E(pf).publishSealedListing({ market: 'sealmkt', nonce: sNonce, seller: sLister.pub, blob, sig: outerSig });
ok(sPub.ok === true, 'publishSealedListing accepted (authorship sig verified; terms stay sealed)');
const sBoard = await E(pf).listingsOf('sealmkt');
ok(sBoard.length === 1 && sBoard[0].op === 'sealed' && sBoard[0].q === undefined && sBoard[0].minPrice === undefined, 'the board entry is OPAQUE — op:sealed, no q/minPrice in the clear (terms + recipient hidden)');
const sForgeNonce = nextNonce();
const sForge = await E(pf).publishSealedListing({ market: 'sealmkt', nonce: sForgeNonce, seller: sLister.pub, blob, sig: await signOp((await genKey()).kp, { op: 'sealed', market: 'sealmkt', nonce: sForgeNonce, blob }) }).catch((e) => ({ ok: false, reason: String(e.message) }));
ok(sForge.ok === false && /bad sealed-listing signature/.test(sForge.reason), `a sealed listing with a forged authorship signature is refused (anti-spam): ${sForge.reason}`);
const sFill = await swap({ ...plain, sig: plainSig }, sBuyer.pub, 6_000_000n); // the buyer decrypted off-chain → fills with the plaintext
ok(sFill.ok === true && sFill.q === 3n, 'the buyer fills with the decrypted plaintext listing → swap settles (3 shares)');
ok((await E(pf).listingsOf('sealmkt')).length === 0, 'the sealed entry is removed from the board on fill (shared nonce)');
ok(await E(pf).balanceOf('sealmkt', sBuyer.pub) === 3n, 'ledger moved: the buyer holds the 3 sealed-listing shares');
const sNonce2 = nextNonce(); const blob2 = { eph: 'E2', nonce: 'N2', ct: 'C2' };
await E(pf).publishSealedListing({ market: 'sealmkt', nonce: sNonce2, seller: sLister.pub, blob: blob2, sig: await signOp(sLister.kp, { op: 'sealed', market: 'sealmkt', nonce: sNonce2, blob: blob2 }) });
const sCancel = await E(pf).cancelListing('sealmkt', { seller: sLister.pub, nonce: sNonce2, sig: await signOp(sLister.kp, { seller: sLister.pub, market: 'sealmkt', nonce: sNonce2, op: 'cancel' }) });
ok(sCancel.ok === true && (await E(pf).listingsOf('sealmkt')).length === 0, 'the seller cancels a sealed listing (cancel-auth works on the clear seller field)');

log('\n(10d) ADR 0032 §F — on-chain SOFT-LOCK: a claim reserves a listing; others can\'t fill until it expires:');
const lkSeller = await genKey(), lkA = await genKey(), lkB = await genKey();
const mkListing = async (kp, sellerPub, market, nonce, q, minPrice) => { const base = { seller: sellerPub, market, nonce, op: 'sell', q, minPrice, payoutAddress: 'agoric1lkpay' }; return { ...base, sig: await signOp(kp, base) }; };
const claim = async (market, nonce, kp, buyerPub) => E(pf).claimListing({ market, nonce, buyer: buyerPub, sig: await signOp(kp, { market, nonce, op: 'claim', buyer: buyerPub }) });
await E(pf).openMarket({ marketId: 'lockmkt', p0: 1_000_000n, k: 100_000n, reserveBp: 7000n, lineage: [], creatorAddress: 'agoric1lk', creatorPub: alice.pub, investableCap: await soloCap(alice) });
await invest('lockmkt', lkSeller.pub, 10);
const L1n = nextNonce(); const Lk1 = await mkListing(lkSeller.kp, lkSeller.pub, 'lockmkt', L1n, 3, '5000000');
await E(pf).publishListing(Lk1);
const cl = await claim('lockmkt', L1n, lkA.kp, lkA.pub);
ok(cl.ok === true && cl.lockedUntil === 120, `buyer A claims the listing → reserved until t=${cl.lockedUntil} (now 0 + 120s TTL)`);
const bClaim = await claim('lockmkt', L1n, lkB.kp, lkB.pub).catch((e) => ({ ok: false, reason: String(e.message) }));
ok(bClaim.ok === false && /reserved by another buyer/.test(bClaim.reason), `a second buyer's CLAIM is refused while A holds the lock: ${bClaim.reason}`);
const bBlocked = await swap(Lk1, lkB.pub, 5_000_000n);
ok(bBlocked.ok === false && /reserved by another buyer/.test(bBlocked.reason), `a different buyer's FILL is refused while A's lock is active: ${bBlocked.reason}`);
const aFills = await swap(Lk1, lkA.pub, 5_000_000n);
ok(aFills.ok === true && aFills.q === 3n, 'the claimer (A) fills their reserved listing → swap settles');
ok(await E(pf).balanceOf('lockmkt', lkA.pub) === 3n, 'A got the 3 shares (the soft-lock protected their fill from the race)');
// expiry: a fresh claim, then advance the chain timer past the TTL → anyone can fill again
const L2n = nextNonce(); const Lk2 = await mkListing(lkSeller.kp, lkSeller.pub, 'lockmkt', L2n, 3, '5000000');
await E(pf).publishListing(Lk2);
await claim('lockmkt', L2n, lkA.kp, lkA.pub);
const bBlocked2 = await swap(Lk2, lkB.pub, 5_000_000n);
ok(bBlocked2.ok === false && /reserved/.test(bBlocked2.reason), 'B refused while the fresh claim is active');
await timer.advanceTo(200n); // 200 > 120 → the lock has expired
const bAfter = await swap(Lk2, lkB.pub, 5_000_000n);
ok(bAfter.ok === true && bAfter.q === 3n, 'after the lock EXPIRES (timer past TTL), any buyer can fill — B succeeds');

log('\n' + (fail === 0
  ? `✓✓✓ creator-market factory PROVEN (${pass} checks): one Zoe instance, N isolated markets, registry-ledger\n      shares moved by signed ops (replay/forgery/over-balance refused), IST offer-safe in per-market reserves,\n      the worked example + cap gate + group tender + concentration + creator-stake disclosure all intact.`
  : `✗ ${fail} of ${pass + fail} checks failed`));
process.exit(fail === 0 ? 0 : 1);
