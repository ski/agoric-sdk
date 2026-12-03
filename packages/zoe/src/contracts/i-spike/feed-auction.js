// @ts-check
/**
 * feed-auction — the Zoe contract for the whole-title feed auction (ADR 0074 §17/§20, #100). A singleton factory
 * (the feed-market / editionMarket shape) managing N feed auctions, delegating the state machine + bid rules to
 * the pure `makeFeedAuction` core (proven in feed-auction.test.mjs) and wiring the real money the core can't touch:
 *
 *   - escrow  ← a per-feed zcfSeat holding the STANDING high bid's IST. A raise moves the new bid in and refunds
 *               the prior bidder out, so the seat always holds exactly the current high bid;
 *   - verify  ← Ed25519 (bundled tweetnacl by default; a verifier may be injected). openAuction is seller-signed;
 *   - publish ← chainStorage (published.moimoiFeedAuction.feeds.<id>) — the worker/UI read the live auction;
 *   - onSettle← at close, pays the seller from escrow, then publishes ONE settlement node
 *               (published.moimoiFeedAuction.settlements.<id>) the worker turns into the single registry transfer
 *               (seller → winner). Money-before-authority: the seller is paid, then the title moves.
 *
 * Bidding is PAYING (offer-safe give: IST) — no signature — exactly like the feed-market buy. Refunds/payouts go
 * to the bidder/seller Agoric addresses carried in offerArgs (resolved to depositFacets), tracked per auction.
 *
 * Issuers:     { Capital: <IST issuer> }
 * privateArgs: { namesByAddress, storageNode, timerService, verifier? }
 */
import { Far, E } from '@endo/far';
import { AmountMath } from '@agoric/ertp';
import { atomicRearrange, withdrawFromSeat } from '../../contractSupport/index.js';
import { M } from '@agoric/store';
import nacl from './tweetnacl.js';
import { makeFeedAuction } from './feed-auction-core.js';

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const B64LUT = (() => { const m = {}; for (let i = 0; i < B64.length; i++) m[B64[i]] = i; return m; })();
const b64uToBytes = (s) => { let bits = 0, val = 0; const out = []; for (const ch of String(s)) { const d = B64LUT[ch]; if (d === undefined) continue; val = (val << 6) | d; bits += 6; if (bits >= 8) { bits -= 8; out.push((val >> bits) & 0xff); } } return new Uint8Array(out); };

export const start = async (zcf, privateArgs) => {
  const { Capital: istBrand } = zcf.getTerms().brands;
  const { namesByAddress, storageNode, timerService, verifier, monetaryPolicy } = privateArgs;
  const ist = (v) => AmountMath.make(istBrand, v);
  const depositFacetFor = (a) => E(namesByAddress).lookup(a, 'depositFacet');
  const verify = verifier
    ? (pub, msg, sig) => E(verifier).verify(pub, msg, sig)
    : (pub, msg, sig) => { try { return nacl.sign.detached.verify(msg, b64uToBytes(sig), b64uToBytes(pub)); } catch { return false; } };
  const nowMs = async () => { const t = await E(timerService).getCurrentTimestamp(); return Number(t && typeof t === 'object' ? t.absValue : t); };

  // per-feed escrow seat (holds the standing high bid) + the bidder/seller payout addresses the core doesn't know.
  const escrows = new Map(); // feedId -> zcfSeat
  const addrs = new Map();   // feedId -> { seller, highBidder } Agoric payout addresses
  const escrowOf = (id) => { let s = escrows.get(id); if (!s) { ({ zcfSeat: s } = zcf.makeEmptySeatKit()); escrows.set(id, s); } return s; };
  const escrowVal = (id) => { const a = escrows.get(id)?.getCurrentAllocation().Capital; return a ? a.value : 0n; };

  const safe = (id) => String(id).replace(/[^a-zA-Z0-9_-]/g, '_');
  const feedsNodeP = storageNode ? E(storageNode).makeChildNode('feeds') : null;
  const settleNodeP = storageNode ? E(storageNode).makeChildNode('settlements') : null;
  const publish = async (id, view) => { if (!feedsNodeP) return; try { const c = await E(await feedsNodeP).makeChildNode(safe(id)); await E(c).setValue(JSON.stringify(view)); } catch { /* best-effort */ } };
  const onSettle = async (s) => { if (!settleNodeP) return; try { const c = await E(await settleNodeP).makeChildNode(safe(s.feedId)); await E(c).setValue(JSON.stringify(s)); } catch { /* best-effort */ } };

  const core = makeFeedAuction({ verify, publish, onSettle });

  const fail = (seat, err) => { if (!seat.hasExited()) seat.exit(err); return harden({ ok: false, reason: String((err && err.message) || err) }); };
  const bidShape = M.splitRecord({ give: { Capital: M.any() } });

  return harden({
    publicFacet: Far('feedAuction', {
      getState: (id) => core.getState(id),
      minNextBid: (id) => core.minNextBid(id),

      // PLACE A BID — give Bid (offer-safe IST). Paying is the authority. The core enforces reserve/increment/
      // timing; on a raise it names the prior high bidder to refund. Escrow ends holding exactly this bid; the
      // prior bid is returned to its bidder's address. offerArgs: { feedId, bidderPub, bidderAddress }.
      makeBidInvitation: () => zcf.makeInvitation(async (seat, offerArgs) => {
        try {
          const feedId = offerArgs && offerArgs.feedId;
          const bidderPub = offerArgs && offerArgs.bidderPub;
          const bidderAddress = offerArgs && offerArgs.bidderAddress;
          if (!feedId || !bidderPub || !bidderAddress) throw Error('offerArgs { feedId, bidderPub, bidderAddress } required');
          const amount = seat.getProposal().give.Capital.value;
          const r = core.placeBid({ feedId, bidder: bidderPub, amount, now: await nowMs() }); // throws if invalid
          // move THIS bid into escrow (escrow momentarily holds old + new), then refund the prior high bidder out.
          atomicRearrange(zcf, harden([[seat, escrowOf(feedId), { Capital: ist(amount) }]]));
          seat.exit();
          const prior = addrs.get(feedId);
          if (r.refund && prior?.highBidder) {
            try { const pay = await withdrawFromSeat(zcf, escrowOf(feedId), harden({ Capital: ist(BigInt(r.refund.amount)) })); await E(depositFacetFor(prior.highBidder)).receive(pay.Capital); }
            catch { /* prior bidder unprovisioned — their refund stays recoverable in escrow */ }
          }
          addrs.set(feedId, { ...(prior || {}), highBidder: bidderAddress });
          return harden({ ok: true, feedId, highBidder: bidderPub, highBid: r.highBid, minNextBid: r.minNextBid, escrow: String(escrowVal(feedId)) });
        } catch (err) { return fail(seat, err); }
      }, 'place bid', undefined, bidShape),

      // SIGNED / NO-VALUE OPS — openAuction (seller-signed) + settleAuction (unsigned, after close). Driven as an
      // empty-proposal offer carrying offerArgs.payload. openAuction records the seller's payout address so settle
      // can pay them from escrow; settle pays the seller, then publishes the ONE title-transfer settlement.
      makeAuctionOpInvitation: () => zcf.makeInvitation(async (seat, offerArgs) => {
        try {
          seat.exit();
          const raw = (offerArgs && offerArgs.payload) || {};
          const op = typeof raw === 'string' ? JSON.parse(raw) : raw;
          if (op.op === 'openAuction') {
            const r = await core.openAuction(op);
            if (r.ok && op.sellerAddress) addrs.set(op.feedId, { ...(addrs.get(op.feedId) || {}), seller: op.sellerAddress });
            return harden(r);
          }
          if (op.op === 'settleAuction') {
            const r = await core.settleAuction({ feedId: op.feedId, now: await nowMs() });
            if (r.ok && r.sold) {
              const gross = BigInt(r.price);
              let netPayout = gross;
              if (monetaryPolicy) {
                const minBurn = BigInt(await E(monetaryPolicy).requiredBurn(gross));
                if (minBurn > 0n && minBurn < gross) {
                  const burnPay = await withdrawFromSeat(zcf, escrowOf(op.feedId), harden({ Capital: ist(minBurn) }));
                  await E(monetaryPolicy).burnPayment(burnPay.Capital);
                  netPayout = gross - minBurn;
                }
              }
              const sellerAddr = addrs.get(op.feedId)?.seller;
              if (sellerAddr && netPayout > 0n) { try { const pay = await withdrawFromSeat(zcf, escrowOf(op.feedId), harden({ Capital: ist(netPayout) })); await E(depositFacetFor(sellerAddr)).receive(pay.Capital); } catch { /* seller unprovisioned — proceeds stay in escrow */ } }
            }
            return harden(r);
          }
          throw Error(`unknown auction op ${op.op}`);
        } catch (err) { if (!seat.hasExited()) seat.exit(err); return harden({ ok: false, reason: String((err && err.message) || err) }); }
      }, 'auction op'),
    }),
  });
};
harden(start);
