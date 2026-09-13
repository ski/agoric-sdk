// @ts-check
/**
 * feed-market-core — the TRADING layer for a market-wrapped feed (ADR 0074 §20, #91). PURE logic, no Zoe:
 * the bonding-curve + NAV accounting + a position LEDGER keyed by holder pubkey, moved by paid buys and
 * signed sells. The Zoe contract (feed-market.js) wires real IST + chain storage to this; the Node test
 * drives it directly — exactly the pure-core/contract split the ownership registry uses (spike e).
 *
 * The point of the split (ADR 0074 §20 — "title vs trading"): a feed's TITLE is a single, indivisible asset
 * whose custodian is recorded on the ownership registry (rare writes). Once a feed is WRAPPED for trading,
 * the market becomes that custodian and ownership churns HERE — position mints/buybacks on the curve, in the
 * market's own vat — with ZERO registry writes per trade. The registry is written exactly TWICE across a
 * feed's whole trading life: once at wrap (custodian → market) and once at unwrap (custodian → the settled
 * controlling holder). That's what keeps "ownership changes are low-frequency" true BY CONSTRUCTION, not by
 * hope. `onSettle` is the ONLY seam that ever asks for a registry write; it fires solely at unwrap.
 *
 * The BENEFICIAL owner while wrapped is the CONTROLLING holder — the largest position holder (a 13D-style
 * "who effectively controls this" read); `controllingHolder` is what the worker resolves for isOnChainOwner
 * while the registry custodian is the market. Positions are a NAT ledger (fractional trading claims), NOT an
 * ERTP asset — the feed itself stays one indivisible title; the ledger just prices/tracks control of it.
 *
 * Injected:
 *   verify(pubB64u, msgBytes, sigB64u) -> boolean|Promise<boolean>   (Ed25519; sells are holder-signed)
 *   publish(feedId, stateView) -> void                              (vstorage projection; best-effort)
 *   onSettle(transfer) -> void|Promise                              (the SINGLE registry transfer at unwrap)
 *   store  { get(id)->rec|undefined, set(id,rec) }                  (defaults to a Map)
 *   params { P0, K, RBP }                                           (default curve; per-feed overridable)
 */
import { curve, costOf, splitOf, navProceeds } from './curve-math.js';

const te = new TextEncoder();

/** Deterministic, recursive, sorted-key serialization — the exact bytes a signer signs (matches cap-verify). */
const canon = (v) => {
  if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
  return JSON.stringify(v);
};
const bi = (x) => (typeof x === 'bigint' ? x : BigInt(x));

export const makeFeedMarket = ({ verify, publish, onSettle, store, params } = {}) => {
  const S = store || (() => { const m = new Map(); return { get: (k) => m.get(k), set: (k, v) => m.set(k, v) }; })();
  const pub = publish || (() => {});
  const settle = onSettle || (() => {});
  const DEF = { P0: bi((params && params.P0) ?? 1_000_000n), K: bi((params && params.K) ?? 100_000n), RBP: bi((params && params.RBP) ?? 7_000n) };

  const get = (id) => { const r = S.get(id); if (!r) throw Error(`feed ${id} not wrapped`); return r; };
  const paramsOf = (r) => ({ P0: r.P0, K: r.K, RBP: r.RBP });
  const navMicro = (r) => (r.supply > 0n ? (r.reserve * 1_000_000n) / r.supply : 0n);

  // the beneficial owner while wrapped: the largest position holder. Ties resolve to the first-seen max (the
  // ledger insertion order); with 0 supply nobody controls it yet, so custody rests with the settle target.
  const controllingHolder = (id) => {
    const r = get(id);
    if (r.supply <= 0n) return r.settleTo;
    let who = r.settleTo, mx = -1n;
    for (const [h, q] of r.balances) if (q > mx) { mx = q; who = h; }
    return who;
  };
  const topHolderBps = (r) => { if (r.supply <= 0n) return 0n; let mx = 0n; for (const q of r.balances.values()) if (q > mx) mx = q; return (mx * 10000n) / r.supply; };

  const view = (id, r) => harden({
    feedId: id, wrapped: r.wrapped, custodian: r.custodian, settleTo: r.settleTo,
    supply: String(r.supply), reserve: String(r.reserve), navMicro: String(navMicro(r)),
    nextPrice: String(r.supply >= 0n ? curve(r.P0, r.K, r.supply) : 0n),
    controlling: r.wrapped ? controllingHolder(id) : null, topHolderBps: String(topHolderBps(r)),
    p0: String(r.P0), k: String(r.K), reserveBp: String(r.RBP), opSeq: String(r.opSeq),
  });
  const project = (id) => { try { pub(id, view(id, get(id))); } catch { /* best-effort */ } };

  const credit = (r, h, q) => { r.balances.set(h, (r.balances.get(h) || 0n) + q); r.opSeq += 1n; };
  const debit = (r, h, q) => { const b = r.balances.get(h) || 0n; if (b < q) throw Error('insufficient positions'); const nb = b - q; if (nb === 0n) r.balances.delete(h); else r.balances.set(h, nb); r.opSeq += 1n; };

  return harden({
    /** WRAP a feed for trading — signed by the feed's CURRENT registry owner (`ownerPub`), authorizing the
     *  market to become its registry custodian. The worker cross-checks ownerPub against the on-chain owner
     *  and performs the ONE registry transfer (owner → custodian) alongside this; the core records the wrap.
     *  Idempotent-ish: re-wrapping an already-wrapped feed is refused (the custodian would double-move). */
    wrapFeed: async ({ feedId, ownerPub, custodian, settleTo, p0, k, reserveBp, lineage, sig }) => {
      if (!feedId || !ownerPub || !custodian) throw Error('feedId, ownerPub, custodian required');
      const existing = S.get(feedId);
      if (existing && existing.wrapped) throw Error('feed already wrapped');
      const msg = te.encode(canon({ op: 'wrapFeed', feedId, custodian, settleTo: settleTo ?? ownerPub }));
      if (!(await verify(ownerPub, msg, sig))) throw Error('bad wrap signature (not the feed owner)');
      const r = {
        feedId, wrapped: true, custodian, settleTo: settleTo ?? ownerPub,
        reserve: 0n, supply: 0n, balances: new Map(), opSeq: 0n,
        P0: p0 != null ? bi(p0) : DEF.P0, K: k != null ? bi(k) : DEF.K, RBP: reserveBp != null ? bi(reserveBp) : DEF.RBP,
        lineage: lineage || [], lineageBps: (lineage || []).map((l) => bi(l.bp)),
      };
      S.set(feedId, r); project(feedId);
      return harden({ ok: true, feedId, custodian, settleTo: r.settleTo });
    },

    /** BUY positions — PAYING is the authority (no signature). Prices `q` units up the curve from the current
     *  (reserve, supply); returns the cost split so the contract can fund reserve/creator/lineage from the
     *  buyer's IST. Mutates supply/reserve/ledger. ZERO registry writes — this is the churn §20 keeps off-chain. */
    buyPosition: ({ feedId, holder, q }) => {
      const r = get(feedId);
      if (!r.wrapped) throw Error('feed is not wrapped for trading');
      if (!holder) throw Error('holder required');
      const n = bi(q); if (n <= 0n) throw Error('q > 0 required');
      const cost = costOf(r.reserve, r.supply, n, paramsOf(r));
      const { toReserve, toLineage, toCreator } = splitOf(cost, r.RBP, r.lineageBps);
      r.reserve += toReserve; r.supply += n; credit(r, holder, n);
      project(feedId);
      return harden({ ok: true, feedId, holder, minted: String(n), cost: String(cost), toReserve: String(toReserve), toCreator: String(toCreator), toLineage: toLineage.map(String), supply: String(r.supply), reserve: String(r.reserve) });
    },

    /** SELL (buy-back) positions at pro-rata NAV — HOLDER-signed (the ledger has no bearer asset to `give`, so
     *  the signature is the auth). Proceeds = q · reserve/supply (never the nominal curve — solvent by
     *  construction, ADR 0031 §3). Burns the positions; the contract pays `proceeds` IST from reserve to the
     *  holder. Still ZERO registry writes. Replay-bound to the ledger opSeq. */
    sellPosition: async ({ feedId, holder, q, seq, sig }) => {
      const r = get(feedId);
      if (!r.wrapped) throw Error('feed is not wrapped for trading');
      const n = bi(q); if (n <= 0n) throw Error('q > 0 required');
      if (bi(seq) !== r.opSeq) throw Error(`stale seq (have ${r.opSeq})`);
      const msg = te.encode(canon({ op: 'sellPosition', feedId, q: String(n), seq: String(r.opSeq) }));
      if (!(await verify(holder, msg, sig))) throw Error('bad sell signature');
      const proceeds = navProceeds(n, r.reserve, r.supply);
      debit(r, holder, n); r.supply -= n; r.reserve -= proceeds;
      project(feedId);
      return harden({ ok: true, feedId, holder, boughtBack: String(n), proceeds: String(proceeds), supply: String(r.supply), reserve: String(r.reserve) });
    },

    /** FILL A BEARER SELL LISTING (#82/11) — the SECONDARY market: positions move holder→holder at a negotiated
     *  price, instead of being minted from or burned back into the curve. Alice signs a listing off-chain and hands
     *  the string to Bob by any channel; Bob signs his accept; the contract verifies BOTH and moves shares one way and
     *  IST the other. No relay and no central signing key is involved, which is the whole P2P point.
     *
     *  WHY NOT the existing ops: routing this through `sellPosition` + `buyPosition` would pay Alice pro-rata NAV and
     *  charge Bob the curve price, so the negotiated price — the only reason to write a listing — would be discarded.
     *
     *  SUPPLY AND RESERVE DO NOT MOVE. Nothing is minted or burned; this is a transfer of existing claims, so the
     *  curve is untouched and the market stays solvent by construction. `controllingHolder` CAN change as a result,
     *  which is correct and is the point of a block trade — a secondary sale is exactly how control shifts without a
     *  registry write.
     *
     *  REPLAY: a bearer listing cannot be bound to `opSeq` the way a holder-signed sell is — it is minted ahead of
     *  time and everyone else's trades move the sequence. So it carries its own `nonce`, and the FILLED QUANTITY per
     *  nonce is recorded: partial fills are allowed (Bob may take 10 of 50), over-filling is refused, and a nonce
     *  cannot be drained twice. `exp` is honoured because every offer on this stack has a window. */
    fillListing: async ({ feedId, listing, buyer, q, priceMicro, buyerSig, now, pay }) => {
      const r = get(feedId);
      if (!r.wrapped) throw Error('feed is not wrapped for trading');
      if (!listing || typeof listing !== 'object') throw Error('listing required');
      const { seller, nonce, q: offered, minPrice, payoutAddress, exp, sig } = listing;
      if (!seller || !nonce || !payoutAddress) throw Error('listing needs seller, nonce and payoutAddress');
      if (!buyer) throw Error('buyer required');
      if (String(listing.feedId) !== String(feedId)) throw Error('listing is for a different market');
      if (buyer === seller) throw Error('a seller cannot fill their own listing');

      const offeredN = bi(offered); const wantN = bi(q);
      const minP = bi(minPrice); const priceN = bi(priceMicro);
      if (offeredN <= 0n) throw Error('listing q > 0 required');
      if (wantN <= 0n) throw Error('q > 0 required');
      if (priceN < minP) throw Error(`price below the listing minimum (${minP} per share)`);
      if (exp != null && bi(now ?? 0n) > bi(exp)) throw Error('that listing has expired');

      // The SELLER's authorization, over exactly the terms — a listing whose q or minimum was edited in transit no
      // longer verifies, so the bearer string is safe to pass through any channel.
      const sellMsg = te.encode(canon({ op: 'sellListing', feedId: String(feedId), nonce: String(nonce), q: String(offeredN), minPrice: String(minP), payoutAddress: String(payoutAddress), exp: exp == null ? null : String(bi(exp)) }));
      if (!(await verify(seller, sellMsg, sig))) throw Error('bad listing signature (not the seller)');

      // The BUYER's accept, so the fill is two-sided: neither party can be committed to terms they did not sign, and
      // the chain has both halves (ADR 0032 / #82's P2P note, step 5-6).
      const fillMsg = te.encode(canon({ op: 'fillListing', feedId: String(feedId), nonce: String(nonce), q: String(wantN), priceMicro: String(priceN) }));
      if (!(await verify(buyer, fillMsg, buyerSig))) throw Error('bad fill signature (not the buyer)');

      if (!r.fills) r.fills = new Map();
      const already = r.fills.get(String(nonce)) || 0n;
      if (already + wantN > offeredN) throw Error(`listing only has ${offeredN - already} of ${offeredN} shares left`);

      // Does the seller actually still hold them? Asked BEFORE the payment, not just implicitly by `debit` after it —
      // otherwise a buyer pays and then the fill throws, which is the "charged for nothing" shape.
      if ((r.balances.get(seller) || 0n) < wantN) throw Error(`insufficient positions (seller holds ${r.balances.get(seller) || 0n})`);

      const total = wantN * priceN;
      // MONEY FIRST, LEDGER SECOND — and the order is the offer-safety. `pay` is injected by the contract and moves
      // the buyer's IST to the seller's depositFacet; if it throws (an unprovisioned payee is the realistic case, and
      // the one that silently refunded every priced cap earlier this week) NOTHING has moved yet and the shares stay
      // put. `buyPosition` can treat its creator cut as best-effort because the reserve leg already gave the buyer
      // what they paid for; here the payment IS the whole consideration, so a failed payout must not hand over
      // shares. Same mid-op seam as `unwrapFeed`'s `onSettle`.
      if (pay) await pay(harden({ amount: String(total), to: String(payoutAddress), seller, buyer, q: String(wantN) }));

      // The seller must still HOLD them. `debit` refuses otherwise, which is what stops a listing written against
      // shares since sold elsewhere from conjuring them. Checked before `pay` too, via the balance read below, so a
      // buyer is not charged for a fill that cannot complete.
      debit(r, seller, wantN);
      credit(r, buyer, wantN);
      r.fills.set(String(nonce), already + wantN);
      project(feedId);
      // `pay`/`payTo` is what the CONTRACT must move: the core is pure and never touches IST. Routed to the address
      // named IN THE SIGNED LISTING, never one supplied at fill time — otherwise a buyer could redirect the proceeds.
      return harden({ ok: true, feedId, seller, buyer, filled: String(wantN), priceMicro: String(priceN), pay: String(total), payTo: String(payoutAddress), remaining: String(offeredN - already - wantN), supply: String(r.supply), reserve: String(r.reserve) });
    },

    /** How much of a bearer listing is still fillable — so a surface can say "12 of 50 left" without guessing. */
    listingFilled: (id, nonce) => String((get(id).fills && get(id).fills.get(String(nonce))) || 0n),

    /** UNWRAP — settle the feed back to a plain-key custodian and relinquish trading. Signed by the CONTROLLING
     *  holder (the beneficial owner) — they're taking title out of the market. Fires `onSettle` EXACTLY ONCE:
     *  the single registry transfer (custodian → the controlling holder). After this the feed refuses trades;
     *  the worker performs the registry transfer and un-gates direct transfer. This is the second (and last)
     *  registry write of the feed's trading life. */
    unwrapFeed: async ({ feedId, sig, by, seq }) => {
      const r = get(feedId);
      if (!r.wrapped) throw Error('feed is not wrapped');
      const target = controllingHolder(feedId);
      const signer = by || target;
      if (signer !== target) throw Error('only the controlling holder may unwrap');
      if (bi(seq) !== r.opSeq) throw Error(`stale seq (have ${r.opSeq})`);
      const msg = te.encode(canon({ op: 'unwrapFeed', feedId, to: target, seq: String(r.opSeq) }));
      if (!(await verify(signer, msg, sig))) throw Error('bad unwrap signature');
      r.wrapped = false; r.opSeq += 1n;
      const transfer = harden({ feedId, from: r.custodian, to: target });
      await settle(transfer); // the ONE registry write — custodian → the settled owner
      project(feedId);
      return harden({ ok: true, feedId, settledTo: target, transfer });
    },

    controllingHolder,
    isWrapped: (id) => { const r = S.get(id); return !!r && r.wrapped; },
    balanceOf: (id, holder) => String(get(id).balances.get(holder) || 0n),
    quote: (id, q) => String(costOf(get(id).reserve, get(id).supply, bi(q), paramsOf(get(id)))),
    getState: (id) => view(id, get(id)),
  });
};
harden(makeFeedMarket);
