/**
 * Real-Zoe proof for edition-market.js — the FACTORY shape of ADR 0031 (one Zoe instance, N per-post editions as
 * internal state, like creator-market.js). The single-instance math (curve, split, NAV buyback, Invariant 6,
 * solvency) is already proven in edition.test.mjs (11/11) over the SAME curve-math.js; this proves the factory
 * wrapper: the `mintable`-cap open membrane, mint-by-postId, and that two posts' serials never collide.
 *
 *   docker run --rm --entrypoint node \
 *     -v "<repo>/spikes/i-creator-investment:/usr/src/agoric-sdk/packages/zoe/src/contracts/i-spike" \
 *     -w /usr/src/agoric-sdk/packages/zoe/src/contracts/i-spike ghcr.io/agoric/agoric-sdk:dev edition-market.test.mjs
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

// ── sign a mintable cap exactly as src/signed-cap.ts would (WebCrypto Ed25519; verified in-vat by tweetnacl) ──
const te = new TextEncoder();
const b64u = (b) => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const canon = (v) => Array.isArray(v) ? '[' + v.map(canon).join(',') + ']' : (v && typeof v === 'object') ? '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}' : JSON.stringify(v);
const genKey = async () => { const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']); return { kp, pub: b64u(new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey))) }; };
const capStr = (c) => canon({ aud: c.aud, can: [...c.can], exp: c.exp, iss: c.iss, nonce: c.nonce, prt: c.prt, sub: c.sub });
const sha = async (s) => b64u(new Uint8Array(await crypto.subtle.digest('SHA-256', te.encode(s))));
const signCap = async (kp, claims) => { const msg = capStr(claims); const sig = b64u(new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, kp.privateKey, te.encode(msg)))); return { claims, sig, id: await sha(msg + sig) }; };
const signRevoke = async (kp, capId) => b64u(new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, kp.privateKey, te.encode(canon({ cap: capId, op: 'revokeMarket' })))));
const mintableCap = (k, postId) => signCap(k.kp, { iss: k.pub, aud: k.pub, sub: `edition:${postId}`, can: ['mintable'], prt: null, exp: null, nonce: 'ed-1' });

const { zoeService: zoe } = makeZoeKitForTest();
const ist = makeIssuerKit('IST');
const istAmt = (v) => AmountMath.make(ist.brand, v);
const purses = new Map();
const facetFor = (a) => { if (!purses.has(a)) purses.set(a, ist.issuer.makeEmptyPurse()); return purses.get(a).getDepositFacet(); };
const bal = (a) => (purses.has(a) ? purses.get(a).getCurrentAmount().value : 0n);
const namesByAddress = Far('namesByAddress', { lookup: async (a, k) => { if (k !== 'depositFacet') throw Error(k); return facetFor(a); } });
const bundle = await bundleSource(require.resolve('./edition-market.js'));
const installation = await E(zoe).install(bundle);
const { instance } = await E(zoe).startInstance(installation, harden({ Capital: ist.issuer }), harden({}), harden({ namesByAddress }));
const pf = await E(zoe).getPublicFacet(instance);
const editionBrand = await E(pf).editionBrand();
const editionIssuer = await E(pf).editionIssuer();

const CREATOR = 'agoric1creator', ANCESTOR = 'agoric1ancestor';
const open = (postId, creatorPub, cap) => E(pf).openEdition(harden({ postId, p0: 1_000_000n, k: 100_000n, reserveBp: 7000n, lineage: [{ address: ANCESTOR, bp: 500n }], creatorAddress: CREATOR, creatorPub, mintableCap: cap }));
async function mint(postId, count) {
  const cost = await E(pf).quote(postId, count);
  const seat = await E(zoe).offer(await E(pf).makeMintInvitation(),
    harden({ give: { Capital: istAmt(cost) }, want: { Edition: AmountMath.makeEmpty(editionBrand, AssetKind.SET) } }),
    harden({ Capital: ist.mint.mintPayment(istAmt(cost)) }), harden({ postId, count }));
  return { cost, result: await E(seat).getOfferResult(), payment: await E(seat).getPayout('Edition') };
}
async function buyback(payment) {
  const amt = await E(editionIssuer).getAmountOf(payment);
  const seat = await E(zoe).offer(await E(pf).makeBuybackInvitation(),
    harden({ give: { Edition: amt }, want: { Proceeds: AmountMath.makeEmpty(ist.brand) } }), harden({ Edition: payment }));
  return { result: await E(seat).getOfferResult(), proceeds: (await E(ist.issuer).getAmountOf(await E(seat).getPayout('Proceeds'))).value };
}
async function routeIncome(postId, amt) {
  const seat = await E(zoe).offer(await E(pf).makeRouteIncomeInvitation(),
    harden({ give: { Income: istAmt(amt) } }), harden({ Income: ist.mint.mintPayment(istAmt(amt)) }), harden({ postId }));
  return E(seat).getOfferResult();
}
const serials = (elems) => elems.map((e) => e.n).sort((a, b) => a - b);

log('— edition-market FACTORY (real Zoe, ADR 0031) —\n');
const creator = await genKey();
const POSTA = 'post:alpha', POSTB = 'post:beta';

log('(1) the mintable cap is the open membrane — a forged cap (not rooted in the creator) is refused:');
const attacker = await genKey();
const forged = await signCap(attacker.kp, { iss: attacker.pub, aud: attacker.pub, sub: `edition:${POSTA}`, can: ['mintable'], prt: null, exp: null, nonce: 'ed-1' });
let openForged = await open(POSTA, creator.pub, forged).catch((e) => ({ ok: false, reason: String(e.message) }));
ok(openForged.ok === false && /not rooted/.test(openForged.reason), `openEdition refused the forged cap: ${openForged.reason}`);

log('\n(2) the creator-signed cap opens the edition; mint walks the curve, copies numbered, split pays creator + ancestor:');
const capA = await mintableCap(creator, POSTA);
const opened = await open(POSTA, creator.pub, capA);
ok(opened.ok === true && (await E(pf).isOpen(POSTA)), 'openEdition accepted the creator cap; isOpen() true');
const bob = await mint(POSTA, 5); // copies #0..4
const sA = await E(pf).getState(POSTA);
ok(bob.cost === 6_000_000n, `mint 5 copies for 6 IST (Σ curve 0..4) (got ${bob.cost})`);
ok(JSON.stringify(serials(bob.result.minted)) === JSON.stringify([0, 1, 2, 3, 4]) && bob.result.minted.every((e) => e.postId === POSTA), 'copies #0..#4, all bound to post:alpha (provenance)');
ok(sA.reserve === 4_200_000n, `reserve = 4.2 IST (70%) (got ${sA.reserve})`);
ok(bal(CREATOR) === 1_500_000n, `creator got 1.5 IST (25%) (got ${bal(CREATOR)})`);
ok(bal(ANCESTOR) === 300_000n, `remix ancestor got 0.3 IST (5% lineage) (got ${bal(ANCESTOR)})`);

log('\n(3) a SECOND post is independent — its serials restart at #0, no collision with post:alpha:');
const capB = await mintableCap(creator, POSTB);
await open(POSTB, creator.pub, capB);
const beta = await mint(POSTB, 3); // copies #0..2 of post:beta
ok(JSON.stringify(serials(beta.result.minted)) === JSON.stringify([0, 1, 2]) && beta.result.minted.every((e) => e.postId === POSTB), 'post:beta minted #0..#2 (independent supply)');
ok((await E(pf).getState(POSTA)).supply === 5n && (await E(pf).getState(POSTB)).supply === 3n, 'post:alpha supply 5, post:beta supply 3 — separate ledgers');

log('\n(4) income lifts NAV; buyback redeems at NAV (not the curve); Invariant 6 holds:');
await routeIncome(POSTA, 10_000_000n);
const sBefore = await E(pf).getState(POSTA);
const bobPurse = E(editionIssuer).makeEmptyPurse();
await E(bobPurse).deposit(bob.payment);
const two = await E(bobPurse).withdraw(AmountMath.make(editionBrand, harden([{ postId: POSTA, n: 0 }, { postId: POSTA, n: 1 }])));
const back = await buyback(two);
ok(back.proceeds === (2n * sBefore.reserve) / sBefore.supply, `buyback paid 2·NAV = ${back.proceeds}, not the curve`);
await routeIncome(POSTA, 800_000_000n);
const buy = await mint(POSTA, 1);
const sell = await buyback(buy.payment);
ok(sell.proceeds <= buy.cost, `Invariant 6: mint→buyback not profitable (proceeds ${sell.proceeds} ≤ cost ${buy.cost})`);

log('\n(5) the creator revokes post:beta — new mints refused, but buyback (the floor) stays open:');
const sig = await signRevoke(creator.kp, capB.id);
const rv = await E(pf).revokeEdition(POSTB, { capId: capB.id, sig, by: creator.pub });
ok(rv.ok === true && !(await E(pf).isOpen(POSTB)), 'revokeEdition accepted; isOpen(post:beta) false');
const afterMint = await mint(POSTB, 1);
ok(afterMint.result.ok === false && /not open/.test(afterMint.result.reason), `new mint refused: ${afterMint.result.reason}`);
const betaPurse = E(editionIssuer).makeEmptyPurse();
await E(betaPurse).deposit(beta.payment);
const oneBeta = await E(betaPurse).withdraw(AmountMath.make(editionBrand, harden([{ postId: POSTB, n: 0 }])));
const backBeta = await buyback(oneBeta);
ok(backBeta.result.ok === true && backBeta.proceeds > 0n, `a holder still buys back after revoke (got ${backBeta.proceeds} uist) — the floor is perpetual`);

log('\n(6) a forged revoke signature is rejected:');
const badRv = await E(pf).revokeEdition(POSTA, { capId: capA.id, sig: await signRevoke(attacker.kp, capA.id), by: creator.pub }).catch((e) => ({ ok: false, reason: String(e.message) }));
ok(badRv.ok === false, 'revokeEdition with a non-creator signature is refused');
ok(await E(pf).isOpen(POSTA), 'post:alpha stays open (the forged revoke did nothing)');

/**
 * (7) #70/5 — AN UNPAYABLE CREATOR REFUSES THE MINT, AND NOTHING MOVES.
 *
 * Measured on the live chain first: bob minted three copies of alice's post, the reserve took its exact 70% every
 * time, and 990,000 uist of creator cut simply ceased to exist — `numWantsSatisfied: 1`, no error, `Capital` refunded
 * `+0`. Two faults compounded. `routeToCreatorReserve` WITHDREW the cut from the payout seat before establishing that
 * the route could accept it, so when `getOfferResult()` threw (she has no creatorMarket) the money was already inside
 * an abandoned Zoe offer; the bank-send fallback then found the seat empty and failed for a second, misleading reason.
 * And both failures were reported in a returned record, which this chain's smart wallet CANNOT publish — a copyRecord
 * offer result becomes the literal string `UNPUBLISHED`, so no caller could ever have read the diagnosis.
 *
 * The rule this locks down: value must not move until a destination for it is in hand, and a refusal must REJECT so
 * the error reaches the buyer. A separate instance is needed because the fault is a property of the payee's
 * resolvability, which the shared `namesByAddress` stub above deliberately never fails.
 */
log('\n(7) #70/5 — a creator who cannot be paid refuses the mint (no silent loss):');
const UNPAYABLE = 'agoric1unprovisioned';
const strictNames = Far('namesByAddress', {
  lookup: async (a, k) => {
    if (k !== 'depositFacet') throw Error(k);
    if (a === UNPAYABLE) throw Error(`no such account: ${a}`); // exactly what an unprovisioned payee looks like
    return facetFor(a);
  },
});
const { instance: inst2 } = await E(zoe).startInstance(installation, harden({ Capital: ist.issuer }), harden({}), harden({ namesByAddress: strictNames }));
const pf2 = await E(zoe).getPublicFacet(inst2);
const eb2 = await E(pf2).editionBrand();
const POSTU = 'post:unpayable';
const capU = await mintableCap(creator, POSTU);
const openedU = await E(pf2).openEdition(harden({ postId: POSTU, p0: 1_000_000n, k: 100_000n, reserveBp: 7000n, lineage: [], creatorAddress: UNPAYABLE, creatorPub: creator.pub, mintableCap: capU }));
ok(openedU.ok === true, 'the edition opens — nothing is knowable about payability until someone mints');

const costU = await E(pf2).quote(POSTU, 1n);
const refusal = await E(zoe).offer(
  await E(pf2).makeMintInvitation(),
  harden({ give: { Capital: istAmt(costU) }, want: { Edition: AmountMath.makeEmpty(eb2, AssetKind.SET) } }),
  harden({ Capital: ist.mint.mintPayment(istAmt(costU)) }), harden({ postId: POSTU, count: 1n }),
);
const refused = await E(refusal).getOfferResult().then(
  (r) => ({ rejected: false, r }),
  (e) => ({ rejected: true, msg: String((e && e.message) || e) }),
);
ok(refused.rejected === true, `the mint REJECTS rather than resolving to a record: ${refused.rejected ? refused.msg : JSON.stringify(refused.r)}`);
ok(!!refused.msg && /MINT REFUSED/.test(refused.msg) && /cannot pay the creator/.test(refused.msg), 'the rejection NAMES the cause (a rejection is the only thing the smart wallet publishes)');
const stateU = await E(pf2).getState(POSTU);
ok(stateU.supply === 0n, `supply stayed 0 — no copy was minted (got ${stateU.supply})`);
ok(stateU.reserve === 0n, `the reserve took NOTHING — the curve did not advance (got ${stateU.reserve})`);
const refundU = await E(refusal).getPayout('Capital');
ok((await E(ist.issuer).getAmountOf(refundU)).value === costU, `the buyer got ALL their money back (${costU} uist) — the old path kept it and minted nothing for the creator`);
ok(bal(UNPAYABLE) === 0n, 'and the unpayable creator holds nothing — refusing is not a payout');

log('\n' + (fail === 0
  ? `✓✓✓ edition-market FACTORY PROVEN (${pass} checks): one Zoe instance manages N per-post editions; the mintable\n      cap is the in-vat open membrane (forged refused), mint walks the curve with numbered provenance, two posts\n      keep independent serials, buyback redeems at NAV (Invariant 6), a creator revoke closes minting while the\n      buyback floor stays open, and a mint that cannot pay the creator REFUSES instead of losing her cut (#70/5).`
  : `✗ ${fail} of ${pass + fail} checks failed`));
process.exit(fail === 0 ? 0 : 1);
