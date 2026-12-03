// @ts-check
/**
 * feed-auction-core — the WHOLE-TITLE auction engine for a UNIQUE feed (ADR 0074 §17/§20, #100). A feed is one
 * indivisible title; the curve market (§20) fractionalizes CONTROL, but a creator may instead want to sell the
 * single title outright. This is that path: an English (ascending, timed) auction. PURE logic, no Zoe — the
 * state machine + bid rules; the Zoe contract (feed-auction.js) escrows the real IST and moves the title. Same
 * pure-core / contract split as the feed-market + ownership registry.
 *
 * Money-before-authority (ADR 0020 S4): a bid ESCROWS its IST (paying is the authority — no signature needed,
 * like buyPosition); the previous high bidder is refunded the instant they're topped, so only the standing high
 * bid stays locked. `openAuction` is seller-signed (you can't auction a feed you didn't authorize). `settle` is
 * unsigned — its authority was the seller's open + the winning bid — and fires `onSettle` EXACTLY ONCE: pay the
 * seller from the winner's escrow, then the single registry transfer (seller → winner). Zero bids → no sale,
 * nothing moves.
 *
 * Injected:
 *   verify(pubB64u, msgBytes, sigB64u) -> boolean|Promise<boolean>   (Ed25519; openAuction is seller-signed)
 *   publish(feedId, view) -> void                                    (vstorage projection; best-effort)
 *   onSettle({feedId, winner, price, transfer, payTo}) -> void|Promise  (the ONE title transfer + payout at close)
 *   store  { get(id)->rec|undefined, set(id,rec) }                   (defaults to a Map)
 */
const te = new TextEncoder();
const canon = (v) => {
  if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
  return JSON.stringify(v);
};
const bi = (x) => (typeof x === 'bigint' ? x : BigInt(x));

export const makeFeedAuction = ({ verify, publish, onSettle, store } = {}) => {
  const S = store || (() => { const m = new Map(); return { get: (k) => m.get(k), set: (k, v) => m.set(k, v) }; })();
  const pub = publish || (() => {});
  const settleFn = onSettle || (() => {});
  const get = (id) => { const r = S.get(id); if (!r) throw Error(`no auction for ${id}`); return r; };

  // the MINIMUM acceptable next bid: the reserve if there's no bid yet, else the standing high + the increment.
  const minNextBid = (a) => (a.highBid ? a.highBid.amount + a.minIncrement : a.reservePrice);

  const view = (id, a) => harden({
    feedId: id, seller: a.seller, reservePrice: String(a.reservePrice), minIncrement: String(a.minIncrement),
    endsAt: String(a.endsAt), settled: a.settled, sold: a.sold ?? null, winner: a.winner ?? null,
    highBidder: a.highBid ? a.highBid.bidder : null, highBid: a.highBid ? String(a.highBid.amount) : null,
    minNextBid: String(minNextBid(a)), bidCount: String(a.bidCount),
  });
  const project = (id) => { try { pub(id, view(id, get(id))); } catch { /* best-effort */ } };

  return harden({
    /** OPEN an auction for a feed — seller-signed. The title stays with the seller (or an auction custodian the
     *  worker moves it to) until settle. reservePrice is the floor; minIncrement is the least raise over the
     *  standing high; endsAt is the close timestamp (chain-time units, matching the registry timelock). */
    openAuction: async ({ feedId, sellerPub, reservePrice, minIncrement, endsAt, sig }) => {
      if (!feedId || !sellerPub) throw Error('feedId + sellerPub required');
      const existing = S.get(feedId);
      if (existing && !existing.settled) throw Error('an auction is already open for this feed');
      const rp = bi(reservePrice), inc = bi(minIncrement ?? 1n), end = bi(endsAt);
      if (rp < 0n || inc <= 0n) throw Error('reservePrice >= 0 and minIncrement > 0 required');
      const msg = te.encode(canon({ op: 'openAuction', feedId, reservePrice: String(rp), minIncrement: String(inc), endsAt: String(end) }));
      if (!(await verify(sellerPub, msg, sig))) throw Error('bad open signature (not the seller)');
      const a = { feedId, seller: sellerPub, reservePrice: rp, minIncrement: inc, endsAt: end, highBid: null, bidCount: 0n, settled: false };
      S.set(feedId, a); project(feedId);
      return harden({ ok: true, feedId, reservePrice: String(rp), endsAt: String(end) });
    },

    /** PLACE a bid — PAYING is the authority (the contract escrows `amount` IST from the bidder), so no signature.
     *  Must be at/above the reserve for the first bid, or above the standing high by ≥ minIncrement, and before
     *  endsAt. Returns the previous high bidder to REFUND (the contract releases their escrow); only the new high
     *  stays locked. A bid AT or below the current requirement is rejected (no ties — strict raise). */
    placeBid: ({ feedId, bidder, amount, now }) => {
      const a = get(feedId);
      if (a.settled) throw Error('auction already settled');
      if (bi(now) >= a.endsAt) throw Error('auction has ended');
      if (!bidder) throw Error('bidder required');
      const n = bi(amount);
      const min = minNextBid(a);
      if (n < min) throw Error(`bid must be >= ${min}`);
      const refund = a.highBid ? { bidder: a.highBid.bidder, amount: String(a.highBid.amount) } : null;
      a.highBid = { bidder, amount: n }; a.bidCount += 1n;
      project(feedId);
      return harden({ ok: true, feedId, highBidder: bidder, highBid: String(n), refund, minNextBid: String(minNextBid(a)) });
    },

    /** SETTLE — after endsAt, anyone may trigger (unsigned; authority was the seller's open + the winning bid).
     *  Highest bid wins: fires `onSettle` ONCE — the winner's escrow pays the seller, then the single registry
     *  transfer seller → winner. Zero bids → no sale (the feed stays with the seller; nothing moves). */
    settleAuction: async ({ feedId, now }) => {
      const a = get(feedId);
      if (a.settled) throw Error('already settled');
      if (bi(now) < a.endsAt) throw Error(`auction not ended (ends at ${a.endsAt})`);
      a.settled = true;
      if (a.highBid) {
        // any standing high bid is >= reserve by construction (the first bid's floor IS the reserve).
        a.sold = true; a.winner = a.highBid.bidder;
        const transfer = harden({ feedId, from: a.seller, to: a.highBid.bidder });
        await settleFn(harden({ feedId, winner: a.highBid.bidder, price: String(a.highBid.amount), transfer, payTo: a.seller }));
        project(feedId);
        return harden({ ok: true, sold: true, winner: a.highBid.bidder, price: String(a.highBid.amount), transfer });
      }
      a.sold = false; a.winner = null; project(feedId);
      return harden({ ok: true, sold: false });
    },

    minNextBid: (id) => String(minNextBid(get(id))),
    isOpen: (id, now) => { const a = S.get(id); return !!a && !a.settled && bi(now) < a.endsAt; },
    getState: (id) => view(id, get(id)),
  });
};
harden(makeFeedAuction);
