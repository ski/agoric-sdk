/**
 * Node test for feed-market-core (ADR 0074 §20, #91) — proves the TITLE-vs-TRADING split before on-chain
 * deploy, in plain Node with WebCrypto Ed25519 injected as the market's `verify`.
 *
 * The thesis it proves: a wrapped feed can TRADE at market frequency (positions minting/buying back on the
 * curve) with ZERO writes to the ownership registry. The registry is touched EXACTLY TWICE across the feed's
 * whole trading life — not here per trade. `onSettle` is the only seam that ever asks for a registry write,
 * and it fires solely at unwrap. So a `settleWrites` counter must read 0 through every trade and become 1 the
 * instant the feed unwraps. That's "ownership changes are low-frequency by construction," made testable.
 *
 * Also proves: curve pricing + NAV solvency (buy up the curve, sell back at pro-rata NAV ≤ reserve), the
 * controlling holder resolves to the largest position, and the authorization model (wrap needs the owner's
 * sig, sell needs the holder's, unwrap needs the controlling holder's — forgeries rejected).
 */
import assert from 'node:assert';
import { test } from 'node:test';

// curve-math hardens at module top-level (it's shared with the SES-run Zoe contracts). This is a plain-Node
// logic test — shim harden to a freeze so the pure core loads without the full SES lockdown.
globalThis.harden ??= (x) => { try { return Object.freeze(x); } catch { return x; } };

const { makeFeedMarket } = await import('./feed-market-core.js');

const te = new TextEncoder();
const b64u = (bytes) => Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64u = (s) => new Uint8Array(Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64'));
const canon = (v) => Array.isArray(v) ? '[' + v.map(canon).join(',') + ']'
  : v && typeof v === 'object' ? '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}'
  : JSON.stringify(v);

async function genKey() {
  const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const pub = b64u(new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey)));
  return { kp, pub };
}
const signCanon = async (key, obj) => b64u(new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, key.kp.privateKey, te.encode(canon(obj)))));
const verify = async (pubB64u, msgBytes, sigB64u) => {
  try {
    const pub = await crypto.subtle.importKey('raw', fromB64u(pubB64u), { name: 'Ed25519' }, false, ['verify']);
    return await crypto.subtle.verify({ name: 'Ed25519' }, pub, fromB64u(sigB64u), msgBytes);
  } catch { return false; }
};

// a fresh market per test: capture the vstorage projection + count registry-settlement writes.
async function fixture() {
  const owner = await genKey(); // the feed's current registry owner (authorizes the wrap)
  const custodian = 'MARKETCUSTODIANKEY'; // the market-controlled registry key while wrapped
  const published = new Map();
  let settleWrites = 0;
  const settlements = [];
  const market = makeFeedMarket({
    verify,
    publish: (id, v) => published.set(id, v),
    onSettle: (t) => { settleWrites += 1; settlements.push(t); },
    params: { P0: 1_000_000n, K: 100_000n, RBP: 7_000n },
  });
  const FEED = 'feed:alpha';
  const wrapSig = await signCanon(owner, { op: 'wrapFeed', feedId: FEED, custodian, settleTo: owner.pub });
  const wrap = await market.wrapFeed({ feedId: FEED, ownerPub: owner.pub, custodian, sig: wrapSig });
  return { market, owner, custodian, FEED, published, wrap, get settleWrites() { return settleWrites; }, settlements };
}

test('wrap records the market as custodian without touching the registry per-trade', async () => {
  const f = await fixture();
  assert.equal(f.wrap.ok, true);
  assert.equal(f.wrap.custodian, f.custodian);
  assert.equal(f.wrap.settleTo, f.owner.pub); // default settle target = the wrapping owner
  assert.equal(f.market.isWrapped(f.FEED), true);
  assert.equal(f.settleWrites, 0); // wrap itself is the worker's registry write, not the core's onSettle
});

test('a non-owner cannot wrap a feed', async () => {
  const f = await fixture();
  const mallory = await genKey();
  const badSig = await signCanon(mallory, { op: 'wrapFeed', feedId: 'feed:beta', custodian: 'X', settleTo: mallory.pub });
  await assert.rejects(
    () => f.market.wrapFeed({ feedId: 'feed:beta', ownerPub: f.owner.pub, custodian: 'X', sig: badSig }),
    /bad wrap signature/,
  );
});

test('trading churns positions on the curve with ZERO registry writes', async () => {
  const f = await fixture();
  const alice = await genKey(), bob = await genKey();

  // a burst of buys — this is market-frequency churn; none of it may hit the registry.
  const b1 = f.market.buyPosition({ feedId: f.FEED, holder: alice.pub, q: 5n });
  const b2 = f.market.buyPosition({ feedId: f.FEED, holder: bob.pub, q: 3n });
  const b3 = f.market.buyPosition({ feedId: f.FEED, holder: alice.pub, q: 2n });
  assert.equal(BigInt(b1.supply), 5n);
  assert.equal(BigInt(b2.supply), 8n);
  assert.equal(BigInt(b3.supply), 10n);
  // the curve is monotonic: the later units cost strictly more than the first.
  assert.ok(BigInt(b3.cost) > BigInt(b1.cost) / 5n, 'per-unit price rises up the curve');
  // reserve accrued the reserve-fraction of every buy; supply is the sum of mints.
  assert.equal(BigInt(f.market.getState(f.FEED).supply), 10n);
  assert.ok(BigInt(f.market.getState(f.FEED).reserve) > 0n);

  // a sell (holder-signed) redeems at NAV — solvent: proceeds never exceed the reserve.
  const st = f.market.getState(f.FEED);
  const sellSig = await signCanon(alice, { op: 'sellPosition', feedId: f.FEED, q: '2', seq: st.opSeq });
  const s1 = await f.market.sellPosition({ feedId: f.FEED, holder: alice.pub, q: 2n, seq: st.opSeq, sig: sellSig });
  assert.equal(s1.ok, true);
  assert.ok(BigInt(s1.proceeds) <= BigInt(st.reserve), 'NAV proceeds ≤ reserve (solvent)');
  assert.equal(BigInt(s1.supply), 8n);

  // THE INVARIANT: after all that churn, the registry has not been written once.
  assert.equal(f.settleWrites, 0);
});

test('a sell with a forged/stale signature is rejected', async () => {
  const f = await fixture();
  const alice = await genKey(), mallory = await genKey();
  f.market.buyPosition({ feedId: f.FEED, holder: alice.pub, q: 4n });
  const st = f.market.getState(f.FEED);
  // mallory signs to redeem alice's positions → rejected (not the holder's key).
  const forged = await signCanon(mallory, { op: 'sellPosition', feedId: f.FEED, q: '1', seq: st.opSeq });
  await assert.rejects(() => f.market.sellPosition({ feedId: f.FEED, holder: alice.pub, q: 1n, seq: st.opSeq, sig: forged }), /bad sell signature/);
  // alice signs but for a stale seq → rejected (replay guard).
  const stale = await signCanon(alice, { op: 'sellPosition', feedId: f.FEED, q: '1', seq: '999' });
  await assert.rejects(() => f.market.sellPosition({ feedId: f.FEED, holder: alice.pub, q: 1n, seq: 999n, sig: stale }), /stale seq/);
});

test('controlling holder is the largest position holder', async () => {
  const f = await fixture();
  const alice = await genKey(), bob = await genKey();
  f.market.buyPosition({ feedId: f.FEED, holder: alice.pub, q: 3n });
  f.market.buyPosition({ feedId: f.FEED, holder: bob.pub, q: 7n }); // bob now controls
  assert.equal(f.market.controllingHolder(f.FEED), bob.pub);
  f.market.buyPosition({ feedId: f.FEED, holder: alice.pub, q: 6n }); // alice flips to control (9 vs 7)
  assert.equal(f.market.controllingHolder(f.FEED), alice.pub);
  assert.equal(f.settleWrites, 0);
});

test('unwrap fires EXACTLY ONE registry settlement, to the controlling holder', async () => {
  const f = await fixture();
  const alice = await genKey(), bob = await genKey();
  f.market.buyPosition({ feedId: f.FEED, holder: bob.pub, q: 2n });
  f.market.buyPosition({ feedId: f.FEED, holder: alice.pub, q: 9n }); // alice controls
  assert.equal(f.market.controllingHolder(f.FEED), alice.pub);
  assert.equal(f.settleWrites, 0); // still zero after all trades

  const st = f.market.getState(f.FEED);
  // bob (not the controller) cannot unwrap.
  const bobSig = await signCanon(bob, { op: 'unwrapFeed', feedId: f.FEED, to: alice.pub, seq: st.opSeq });
  await assert.rejects(() => f.market.unwrapFeed({ feedId: f.FEED, by: bob.pub, seq: st.opSeq, sig: bobSig }), /only the controlling holder/);

  // alice (the controller) unwraps → the SINGLE registry write fires.
  const aliceSig = await signCanon(alice, { op: 'unwrapFeed', feedId: f.FEED, to: alice.pub, seq: st.opSeq });
  const u = await f.market.unwrapFeed({ feedId: f.FEED, by: alice.pub, seq: st.opSeq, sig: aliceSig });
  assert.equal(u.ok, true);
  assert.equal(u.settledTo, alice.pub);
  assert.equal(f.settleWrites, 1); // EXACTLY one registry write across the whole life
  assert.deepEqual(f.settlements[0], { feedId: f.FEED, from: f.custodian, to: alice.pub });

  // once unwrapped, trading is refused — title has left the market.
  assert.throws(() => f.market.buyPosition({ feedId: f.FEED, holder: bob.pub, q: 1n }), /not wrapped/);
  assert.equal(f.market.isWrapped(f.FEED), false);
});

test('re-wrapping an already-wrapped feed is refused', async () => {
  const f = await fixture();
  const sig = await signCanon(f.owner, { op: 'wrapFeed', feedId: f.FEED, custodian: f.custodian, settleTo: f.owner.pub });
  await assert.rejects(() => f.market.wrapFeed({ feedId: f.FEED, ownerPub: f.owner.pub, custodian: f.custodian, sig }), /already wrapped/);
});

// ── #82/11 — the BEARER SELL LISTING (secondary market) ──────────────────────────────────────────────────────
// Alice signs a listing off-chain and hands the string to Bob by any channel; Bob signs his accept; the contract
// verifies BOTH and moves shares one way, IST the other. The properties that matter: the curve is NOT involved (a
// transfer of existing claims must not budge supply/reserve), the negotiated price is honoured (the whole reason to
// write a listing rather than sell back at NAV), and a bearer string passed through an untrusted channel can be
// neither edited nor drained twice.

/** A market with alice holding 20 positions, ready to sell some of them privately. */
async function seeded() {
  const f = await fixture();
  const alice = await genKey();
  const bob = await genKey();
  f.market.buyPosition({ feedId: f.FEED, holder: alice.pub, q: 20n });
  return Object.assign(Object.create(Object.getPrototypeOf(f)), f, { alice, bob });
}
const listingFor = async (seller, { feedId, nonce, q, minPrice, payoutAddress, exp = null }) => ({
  feedId, seller: seller.pub, nonce, q: String(q), minPrice: String(minPrice), payoutAddress, exp,
  sig: await signCanon(seller, { op: 'sellListing', feedId, nonce, q: String(q), minPrice: String(minPrice), payoutAddress, exp: exp == null ? null : String(exp) }),
});
const acceptFor = (buyer, { feedId, nonce, q, priceMicro }) =>
  signCanon(buyer, { op: 'fillListing', feedId, nonce, q: String(q), priceMicro: String(priceMicro) });

test('#82/11 a bearer listing fills: shares move, IST is owed to the SIGNED payout address, curve untouched', async () => {
  const f = await seeded();
  const before = f.market.getState(f.FEED);
  const listing = await listingFor(f.alice, { feedId: f.FEED, nonce: 'n1', q: 20n, minPrice: 1_200_000n, payoutAddress: 'agoric1alicepayout' });
  const buyerSig = await acceptFor(f.bob, { feedId: f.FEED, nonce: 'n1', q: 8n, priceMicro: 1_500_000n });
  const r = await f.market.fillListing({ feedId: f.FEED, listing, buyer: f.bob.pub, q: 8n, priceMicro: 1_500_000n, buyerSig });

  assert.equal(r.ok, true);
  assert.equal(r.filled, '8');
  assert.equal(r.pay, String(8n * 1_500_000n));   // the NEGOTIATED price, not NAV and not the curve
  assert.equal(r.payTo, 'agoric1alicepayout');    // from the signed listing, never from the fill call
  assert.equal(r.remaining, '12');
  assert.equal(f.market.balanceOf(f.FEED, f.alice.pub), '12');
  assert.equal(f.market.balanceOf(f.FEED, f.bob.pub), '8');
  // THE SOLVENCY PROPERTY: a secondary trade mints and burns nothing.
  const after = f.market.getState(f.FEED);
  assert.equal(after.supply, before.supply);
  assert.equal(after.reserve, before.reserve);
  assert.equal(f.settleWrites, 0); // and no registry write, as with every other trade
});

test('#82/11 a block trade can shift the controlling holder — that is the point of one', async () => {
  const f = await seeded(); // alice 20
  const listing = await listingFor(f.alice, { feedId: f.FEED, nonce: 'n2', q: 15n, minPrice: 1n, payoutAddress: 'agoric1alicepayout' });
  assert.equal(f.market.getState(f.FEED).controlling, f.alice.pub);
  const buyerSig = await acceptFor(f.bob, { feedId: f.FEED, nonce: 'n2', q: 15n, priceMicro: 1n });
  await f.market.fillListing({ feedId: f.FEED, listing, buyer: f.bob.pub, q: 15n, priceMicro: 1n, buyerSig });
  assert.equal(f.market.getState(f.FEED).controlling, f.bob.pub); // 15 vs 5
});

test('#82/11 the listing terms are TAMPER-EVIDENT — an edited bearer string stops verifying', async () => {
  const f = await seeded();
  const listing = await listingFor(f.alice, { feedId: f.FEED, nonce: 'n3', q: 5n, minPrice: 2_000_000n, payoutAddress: 'agoric1alicepayout' });
  const buyerSig = await acceptFor(f.bob, { feedId: f.FEED, nonce: 'n3', q: 5n, priceMicro: 2_000_000n });
  // Bob lowers the minimum in transit...
  const cheapened = { ...listing, minPrice: '1' };
  await assert.rejects(() => f.market.fillListing({ feedId: f.FEED, listing: cheapened, buyer: f.bob.pub, q: 5n, priceMicro: 1n, buyerSig }), /bad listing signature/);
  // ...or redirects the proceeds to himself.
  const redirected = { ...listing, payoutAddress: 'agoric1bobpayout' };
  await assert.rejects(() => f.market.fillListing({ feedId: f.FEED, listing: redirected, buyer: f.bob.pub, q: 5n, priceMicro: 2_000_000n, buyerSig }), /bad listing signature/);
});

test('#82/11 underpaying the listing minimum is refused', async () => {
  const f = await seeded();
  const listing = await listingFor(f.alice, { feedId: f.FEED, nonce: 'n4', q: 5n, minPrice: 2_000_000n, payoutAddress: 'agoric1alicepayout' });
  const buyerSig = await acceptFor(f.bob, { feedId: f.FEED, nonce: 'n4', q: 5n, priceMicro: 1_999_999n });
  await assert.rejects(() => f.market.fillListing({ feedId: f.FEED, listing, buyer: f.bob.pub, q: 5n, priceMicro: 1_999_999n, buyerSig }), /below the listing minimum/);
});

test('#82/11 the FILL needs the buyer own signature — a listing alone cannot move anyone money', async () => {
  const f = await seeded();
  const mallory = await genKey();
  const listing = await listingFor(f.alice, { feedId: f.FEED, nonce: 'n5', q: 5n, minPrice: 1n, payoutAddress: 'agoric1alicepayout' });
  // Mallory holds the bearer string (that is what bearer means) but signs the accept as himself while naming bob.
  const malloryAccept = await acceptFor(mallory, { feedId: f.FEED, nonce: 'n5', q: 5n, priceMicro: 1n });
  await assert.rejects(() => f.market.fillListing({ feedId: f.FEED, listing, buyer: f.bob.pub, q: 5n, priceMicro: 1n, buyerSig: malloryAccept }), /bad fill signature/);
});

test('#82/11 partial fills accumulate and the nonce cannot be over-drained', async () => {
  const f = await seeded();
  const listing = await listingFor(f.alice, { feedId: f.FEED, nonce: 'n6', q: 10n, minPrice: 1n, payoutAddress: 'agoric1alicepayout' });
  const take = async (q) => f.market.fillListing({ feedId: f.FEED, listing, buyer: f.bob.pub, q, priceMicro: 1n, buyerSig: await acceptFor(f.bob, { feedId: f.FEED, nonce: 'n6', q, priceMicro: 1n }) });
  assert.equal((await take(4n)).remaining, '6');
  assert.equal((await take(6n)).remaining, '0');
  assert.equal(f.market.listingFilled(f.FEED, 'n6'), '10');
  await assert.rejects(() => take(1n), /only has 0 of 10 shares left/); // replay of a drained listing
});

test('#82/11 a listing written against shares the seller no longer holds cannot conjure them', async () => {
  const f = await seeded(); // alice 20
  const listing = await listingFor(f.alice, { feedId: f.FEED, nonce: 'n7', q: 20n, minPrice: 1n, payoutAddress: 'agoric1alicepayout' });
  // alice sells 18 back to the curve first, so only 2 remain behind a listing that promises 20.
  const st = f.market.getState(f.FEED);
  const sellSig = await signCanon(f.alice, { op: 'sellPosition', feedId: f.FEED, q: '18', seq: st.opSeq });
  await f.market.sellPosition({ feedId: f.FEED, holder: f.alice.pub, q: 18n, seq: st.opSeq, sig: sellSig });
  const buyerSig = await acceptFor(f.bob, { feedId: f.FEED, nonce: 'n7', q: 20n, priceMicro: 1n });
  await assert.rejects(() => f.market.fillListing({ feedId: f.FEED, listing, buyer: f.bob.pub, q: 20n, priceMicro: 1n, buyerSig }), /insufficient positions/);
});

test('#82/11 an expired listing, a self-fill, and a wrong-market listing are all refused', async () => {
  const f = await seeded();
  const expired = await listingFor(f.alice, { feedId: f.FEED, nonce: 'n8', q: 5n, minPrice: 1n, payoutAddress: 'agoric1alicepayout', exp: 1000n });
  const sig8 = await acceptFor(f.bob, { feedId: f.FEED, nonce: 'n8', q: 5n, priceMicro: 1n });
  await assert.rejects(() => f.market.fillListing({ feedId: f.FEED, listing: expired, buyer: f.bob.pub, q: 5n, priceMicro: 1n, buyerSig: sig8, now: 1001n }), /expired/);

  const own = await listingFor(f.alice, { feedId: f.FEED, nonce: 'n9', q: 5n, minPrice: 1n, payoutAddress: 'agoric1alicepayout' });
  const sig9 = await acceptFor(f.alice, { feedId: f.FEED, nonce: 'n9', q: 5n, priceMicro: 1n });
  await assert.rejects(() => f.market.fillListing({ feedId: f.FEED, listing: own, buyer: f.alice.pub, q: 5n, priceMicro: 1n, buyerSig: sig9 }), /cannot fill their own/);

  const elsewhere = await listingFor(f.alice, { feedId: 'feed:other', nonce: 'n10', q: 5n, minPrice: 1n, payoutAddress: 'agoric1alicepayout' });
  const sig10 = await acceptFor(f.bob, { feedId: 'feed:other', nonce: 'n10', q: 5n, priceMicro: 1n });
  await assert.rejects(() => f.market.fillListing({ feedId: f.FEED, listing: elsewhere, buyer: f.bob.pub, q: 5n, priceMicro: 1n, buyerSig: sig10 }), /different market/);
});

test('#82/11 MONEY FIRST: a payout that fails leaves the shares exactly where they were', async () => {
  const f = await seeded();
  const listing = await listingFor(f.alice, { feedId: f.FEED, nonce: 'p1', q: 10n, minPrice: 1n, payoutAddress: 'agoric1unprovisioned' });
  const buyerSig = await acceptFor(f.bob, { feedId: f.FEED, nonce: 'p1', q: 10n, priceMicro: 1_000_000n });
  // The realistic failure: the seller's payout address has no depositFacet. Earlier this week that exact case
  // silently refunded every priced cap while still issuing it — here it must issue NOTHING.
  await assert.rejects(
    () => f.market.fillListing({ feedId: f.FEED, listing, buyer: f.bob.pub, q: 10n, priceMicro: 1_000_000n, buyerSig, pay: async () => { throw Error('no depositFacet for agoric1unprovisioned'); } }),
    /no depositFacet/,
  );
  assert.equal(f.market.balanceOf(f.FEED, f.alice.pub), '20'); // untouched
  assert.equal(f.market.balanceOf(f.FEED, f.bob.pub), '0');
  assert.equal(f.market.listingFilled(f.FEED, 'p1'), '0');     // and the nonce is not burnt
});

test('#82/11 the payout is asked for the SIGNED amount and address, before any share moves', async () => {
  const f = await seeded();
  const listing = await listingFor(f.alice, { feedId: f.FEED, nonce: 'p2', q: 10n, minPrice: 1_200_000n, payoutAddress: 'agoric1alicepayout' });
  const buyerSig = await acceptFor(f.bob, { feedId: f.FEED, nonce: 'p2', q: 4n, priceMicro: 1_500_000n });
  const seen = [];
  await f.market.fillListing({
    feedId: f.FEED, listing, buyer: f.bob.pub, q: 4n, priceMicro: 1_500_000n, buyerSig,
    pay: async (p) => { seen.push({ ...p, balAtPayTime: f.market.balanceOf(f.FEED, f.bob.pub) }); },
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].amount, String(4n * 1_500_000n));
  assert.equal(seen[0].to, 'agoric1alicepayout');
  assert.equal(seen[0].balAtPayTime, '0'); // the ledger had NOT moved when the money was asked for
  assert.equal(f.market.balanceOf(f.FEED, f.bob.pub), '4'); // and moved after
});

test('#82/11 a seller who no longer holds enough is refused BEFORE the buyer is charged', async () => {
  const f = await seeded();
  const listing = await listingFor(f.alice, { feedId: f.FEED, nonce: 'p3', q: 20n, minPrice: 1n, payoutAddress: 'agoric1alicepayout' });
  const st = f.market.getState(f.FEED);
  const sellSig = await signCanon(f.alice, { op: 'sellPosition', feedId: f.FEED, q: '18', seq: st.opSeq });
  await f.market.sellPosition({ feedId: f.FEED, holder: f.alice.pub, q: 18n, seq: st.opSeq, sig: sellSig });
  const buyerSig = await acceptFor(f.bob, { feedId: f.FEED, nonce: 'p3', q: 20n, priceMicro: 1n });
  let charged = false;
  await assert.rejects(
    () => f.market.fillListing({ feedId: f.FEED, listing, buyer: f.bob.pub, q: 20n, priceMicro: 1n, buyerSig, pay: async () => { charged = true; } }),
    /insufficient positions/,
  );
  assert.equal(charged, false); // never asked for the money
});
