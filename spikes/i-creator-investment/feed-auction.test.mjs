/**
 * Node test for feed-auction-core (ADR 0074 §17/§20, #100) — the whole-title English auction engine, proven in
 * plain Node with WebCrypto Ed25519 injected as the seller-signature verifier.
 *
 * Proves: only the seller can open; bids must clear the reserve then strictly out-raise by the increment; a bid
 * after close or a settle before close is rejected; each raise refunds exactly the prior high bidder; settle after
 * close fires the ONE title transfer (seller → winner) with the winning price, exactly once; zero bids settle to
 * no-sale (nothing moves); and a settled feed refuses further bids.
 */
import assert from 'node:assert';
import { test } from 'node:test';

globalThis.harden ??= (x) => { try { return Object.freeze(x); } catch { return x; } };
const { makeFeedAuction } = await import('./feed-auction-core.js');

const te = new TextEncoder();
const b64u = (b) => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64u = (s) => new Uint8Array(Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64'));
const canon = (v) => Array.isArray(v) ? '[' + v.map(canon).join(',') + ']'
  : v && typeof v === 'object' ? '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}'
  : JSON.stringify(v);
async function genKey() {
  const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  return { kp, pub: b64u(new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey))) };
}
const signCanon = async (key, obj) => b64u(new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, key.kp.privateKey, te.encode(canon(obj)))));
const verify = async (pub, msg, sig) => {
  try { return await crypto.subtle.verify({ name: 'Ed25519' }, await crypto.subtle.importKey('raw', fromB64u(pub), { name: 'Ed25519' }, false, ['verify']), fromB64u(sig), msg); }
  catch { return false; }
};

const FEED = 'feed:rare';
async function fixture() {
  const seller = await genKey();
  const published = new Map();
  const settlements = [];
  const auction = makeFeedAuction({ verify, publish: (id, v) => published.set(id, v), onSettle: (s) => { settlements.push(s); } });
  const open = async (reserve = 1000n, inc = 100n, endsAt = 500) => {
    const sig = await signCanon(seller, { op: 'openAuction', feedId: FEED, reservePrice: String(reserve), minIncrement: String(inc), endsAt: String(endsAt) });
    return auction.openAuction({ feedId: FEED, sellerPub: seller.pub, reservePrice: reserve, minIncrement: inc, endsAt, sig });
  };
  return { auction, seller, published, settlements, open };
}

test('only the seller can open an auction', async () => {
  const f = await fixture();
  const mallory = await genKey();
  const badSig = await signCanon(mallory, { op: 'openAuction', feedId: FEED, reservePrice: '1000', minIncrement: '100', endsAt: '500' });
  await assert.rejects(() => f.auction.openAuction({ feedId: FEED, sellerPub: f.seller.pub, reservePrice: 1000n, minIncrement: 100n, endsAt: 500, sig: badSig }), /bad open signature/);
  const ok = await f.open();
  assert.equal(ok.ok, true);
  assert.equal(f.auction.getState(FEED).minNextBid, '1000'); // first bid floor = reserve
});

test('a bid below the reserve is rejected; at the reserve is accepted', async () => {
  const f = await fixture(); await f.open(1000n, 100n, 500);
  const alice = await genKey();
  assert.throws(() => f.auction.placeBid({ feedId: FEED, bidder: alice.pub, amount: 999n, now: 10 }), /bid must be >= 1000/);
  const r = f.auction.placeBid({ feedId: FEED, bidder: alice.pub, amount: 1000n, now: 10 });
  assert.equal(r.highBid, '1000');
  assert.equal(r.refund, null); // first bid refunds nobody
  assert.equal(f.auction.getState(FEED).minNextBid, '1100'); // reserve + increment
});

test('a raise must clear the standing high by the increment, and refunds the prior bidder', async () => {
  const f = await fixture(); await f.open(1000n, 100n, 500);
  const alice = await genKey(), bob = await genKey();
  f.auction.placeBid({ feedId: FEED, bidder: alice.pub, amount: 1000n, now: 10 });
  // 1099 does not clear 1000 + 100 → rejected
  assert.throws(() => f.auction.placeBid({ feedId: FEED, bidder: bob.pub, amount: 1099n, now: 20 }), /bid must be >= 1100/);
  // 1100 clears → bob is high, alice refunded exactly her 1000
  const r = f.auction.placeBid({ feedId: FEED, bidder: bob.pub, amount: 1100n, now: 20 });
  assert.equal(r.highBidder, bob.pub);
  assert.deepEqual(r.refund, { bidder: alice.pub, amount: '1000' });
});

test('bids after close, and settle before close, are rejected', async () => {
  const f = await fixture(); await f.open(1000n, 100n, 500);
  const alice = await genKey();
  f.auction.placeBid({ feedId: FEED, bidder: alice.pub, amount: 1000n, now: 10 });
  assert.throws(() => f.auction.placeBid({ feedId: FEED, bidder: alice.pub, amount: 2000n, now: 500 }), /auction has ended/);
  await assert.rejects(() => f.auction.settleAuction({ feedId: FEED, now: 499 }), /not ended/);
});

test('settle after close fires ONE transfer to the winner at the winning price', async () => {
  const f = await fixture(); await f.open(1000n, 100n, 500);
  const alice = await genKey(), bob = await genKey();
  f.auction.placeBid({ feedId: FEED, bidder: alice.pub, amount: 1000n, now: 10 });
  f.auction.placeBid({ feedId: FEED, bidder: bob.pub, amount: 1500n, now: 20 }); // bob leads
  f.auction.placeBid({ feedId: FEED, bidder: alice.pub, amount: 1600n, now: 30 }); // alice retakes
  const r = await f.auction.settleAuction({ feedId: FEED, now: 500 });
  assert.equal(r.sold, true);
  assert.equal(r.winner, alice.pub);
  assert.equal(r.price, '1600');
  assert.equal(f.settlements.length, 1); // EXACTLY one settlement
  assert.deepEqual(f.settlements[0].transfer, { feedId: FEED, from: f.seller.pub, to: alice.pub });
  assert.equal(f.settlements[0].payTo, f.seller.pub);
  assert.equal(f.settlements[0].price, '1600');
  // settled → no more bids, no double-settle
  assert.throws(() => f.auction.placeBid({ feedId: FEED, bidder: bob.pub, amount: 2000n, now: 400 }), /already settled/);
  await assert.rejects(() => f.auction.settleAuction({ feedId: FEED, now: 600 }), /already settled/);
});

test('an auction with zero bids settles to no-sale — nothing moves', async () => {
  const f = await fixture(); await f.open(1000n, 100n, 500);
  const r = await f.auction.settleAuction({ feedId: FEED, now: 500 });
  assert.equal(r.sold, false);
  assert.equal(f.settlements.length, 0); // the title never moved
});

test('a fresh auction can open once the prior one has settled', async () => {
  const f = await fixture(); await f.open(1000n, 100n, 500);
  await f.auction.settleAuction({ feedId: FEED, now: 500 }); // no-sale
  const reopened = await f.open(2000n, 200n, 900);
  assert.equal(reopened.ok, true);
  assert.equal(f.auction.getState(FEED).reservePrice, '2000');
});

test('cannot open a second auction while one is live', async () => {
  const f = await fixture(); await f.open(1000n, 100n, 500);
  await assert.rejects(() => f.open(1500n, 100n, 800), /already open/);
});
