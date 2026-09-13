// @ts-check
/**
 * feed-market — the Zoe contract for ADR 0074 §20 (#91): the TRADING venue for market-wrapped feeds. A
 * singleton factory (the edition-market / lendingRegistry deploy shape: ONE Zoe instance manages N wrapped
 * feeds as internal state), delegating ALL pricing/ledger/auth to the pure `makeFeedMarket` core (proven in
 * feed-market.test.mjs) and wiring the real money + chain storage the core can't touch:
 *
 *   - reserve  ← a per-feed zcfSeat holding real IST (the core tracks the mirrored bigint for the curve/NAV);
 *   - verify   ← Ed25519. Default = the bundled pure-JS tweetnacl (runs under XS/SES); a `verifier` may be
 *                injected (the Node proof). Sells + wrap/unwrap are signature-gated inside the core.
 *   - publish  ← chainStorage (published.moimoiFeedMarket.feeds.<feedId>) — the projection the worker reads
 *                to resolve the controlling holder (the beneficial owner) while the registry custodian is us;
 *   - onSettle ← publishes the ONE settlement intent at unwrap (published.moimoiFeedMarket.settlements.<id>)
 *                — the worker picks it up and performs the single registry transfer (custodian → the settled
 *                holder). The contract holds no chain key; it only DECLARES the settled owner. Zero per-trade
 *                registry writes — that's the whole §20 thesis, kept true by construction.
 *
 * Issuers:     { Capital: <IST issuer> }
 * privateArgs: { namesByAddress, storageNode, verifier? }
 */
import { Far, E } from '@endo/far';
import { AmountMath } from '@agoric/ertp';
import { atomicRearrange, withdrawFromSeat } from '../../contractSupport/index.js';
import { M } from '@agoric/store';
import nacl from './tweetnacl.js';
import { makeFeedMarket } from './feed-market-core.js';

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const B64LUT = (() => { const m = {}; for (let i = 0; i < B64.length; i++) m[B64[i]] = i; return m; })();
const b64uToBytes = (s) => { let bits = 0, val = 0; const out = []; for (const ch of String(s)) { const d = B64LUT[ch]; if (d === undefined) continue; val = (val << 6) | d; bits += 6; if (bits >= 8) { bits -= 8; out.push((val >> bits) & 0xff); } } return new Uint8Array(out); };

export const start = async (zcf, privateArgs) => {
  const { Capital: istBrand } = zcf.getTerms().brands;
  const { namesByAddress, storageNode, verifier } = privateArgs;
  const ist = (v) => AmountMath.make(istBrand, v);
  const depositFacetFor = (a) => E(namesByAddress).lookup(a, 'depositFacet');
  const verify = verifier
    ? (pub, msg, sig) => E(verifier).verify(pub, msg, sig)
    : (pub, msg, sig) => { try { return nacl.sign.detached.verify(msg, b64uToBytes(sig), b64uToBytes(pub)); } catch { return false; } };

  // per-feed reserve seats hold the real IST; the core mirrors the value for curve/NAV math. Kept in sync:
  // the core returns the reserve delta of each op and we move exactly that between the buyer/holder and the seat.
  const reserves = new Map(); // feedId -> zcfSeat
  const reserveOf = (id) => { let s = reserves.get(id); if (!s) { ({ zcfSeat: s } = zcf.makeEmptySeatKit()); reserves.set(id, s); } return s; };
  const reserveVal = (id) => { const a = reserves.get(id)?.getCurrentAllocation().Reserve; return a ? a.value : 0n; };

  const safe = (id) => String(id).replace(/[^a-zA-Z0-9_-]/g, '_');
  const feedsNodeP = storageNode ? E(storageNode).makeChildNode('feeds') : null;
  const settleNodeP = storageNode ? E(storageNode).makeChildNode('settlements') : null;
  const publish = async (id, view) => { if (!feedsNodeP) return; try { const c = await E(await feedsNodeP).makeChildNode(safe(id)); await E(c).setValue(JSON.stringify(view)); } catch { /* best-effort */ } };
  const onSettle = async (transfer) => { if (!settleNodeP) return; try { const c = await E(await settleNodeP).makeChildNode(safe(transfer.feedId)); await E(c).setValue(JSON.stringify(transfer)); } catch { /* best-effort */ } };

  const core = makeFeedMarket({ verify, publish, onSettle });

  const fail = (seat, err) => { if (!seat.hasExited()) seat.exit(err); return harden({ ok: false, reason: String((err && err.message) || err) }); };
  const buyShape = M.splitRecord({ give: { Capital: M.any() } });

  return harden({
    publicFacet: Far('feedMarket', {
      isWrapped: (id) => core.isWrapped(id),
      getState: (id) => core.getState(id),
      quote: (id, q) => core.quote(id, q),
      controllingHolder: (id) => core.controllingHolder(id),
      balanceOf: (id, holder) => core.balanceOf(id, holder),

      // BUY positions — give Capital (offer-safe). Paying is the auth; the curve sets the price; the split funds
      // the reserve (raising NAV) + the creator/lineage. Overpayment is refunded (stays in the seat → returned
      // on exit). ZERO registry writes.
      makeBuyPositionInvitation: () => zcf.makeInvitation(async (seat, offerArgs) => {
        try {
          const feedId = offerArgs && offerArgs.feedId;
          const holder = offerArgs && offerArgs.holder;
          const q = BigInt((offerArgs && offerArgs.q) || 0);
          if (!feedId || !holder || q <= 0n) throw Error('offerArgs { feedId, holder, q>0 } required');
          const given = seat.getProposal().give.Capital.value;
          const cost = BigInt(core.quote(feedId, q));
          if (given < cost) throw Error(`underpaid: need ${cost}, gave ${given}`);
          const r = core.buyPosition({ feedId, holder, q }); // mutates the core (reserve/supply/ledger)
          const toReserve = BigInt(r.toReserve);
          const payoutTotal = cost - toReserve; // creator + lineage cuts
          const { zcfSeat: payout } = zcf.makeEmptySeatKit();
          atomicRearrange(zcf, harden([
            [seat, reserveOf(feedId), { Capital: ist(toReserve) }, { Reserve: ist(toReserve) }],
            [seat, payout, { Capital: ist(payoutTotal) }],
          ]));
          seat.exit(); // any overpayment (given - cost) returns to the buyer
          // creator/lineage payouts are BEST-EFFORT — an unprovisioned payee must not roll back the completed buy.
          const dests = [];
          if (BigInt(r.toCreator) > 0n && offerArgs.creatorAddress) dests.push({ address: offerArgs.creatorAddress, value: BigInt(r.toCreator) });
          const lin = (offerArgs.lineage || []);
          (r.toLineage || []).forEach((v, i) => { if (BigInt(v) > 0n && lin[i]?.address) dests.push({ address: lin[i].address, value: BigInt(v) }); });
          for (const d of dests) { try { const pay = await withdrawFromSeat(zcf, payout, harden({ Capital: ist(d.value) })); await E(depositFacetFor(d.address)).receive(pay.Capital); } catch { /* payee unprovisioned — cut stays in payout */ } }
          if (!payout.hasExited()) payout.exit();
          return harden({ ok: true, feedId, holder, minted: r.minted, cost: r.cost, supply: r.supply, reserve: String(reserveVal(feedId)) });
        } catch (err) { return fail(seat, err); }
      }, 'buy feed position', undefined, buyShape),

      // SELL positions — want Proceeds (the ledger has no bearer asset, so the auth is the HOLDER signature in
      // offerArgs.payload). Redeems at pro-rata NAV from the reserve seat. Still ZERO registry writes.
      makeSellPositionInvitation: () => zcf.makeInvitation(async (seat, offerArgs) => {
        try {
          const raw = (offerArgs && offerArgs.payload) || {};
          const op = typeof raw === 'string' ? JSON.parse(raw) : raw; // { feedId, holder, q, seq, sig }
          const before = reserveVal(op.feedId);
          const r = await core.sellPosition(op); // verifies the holder sig + seq; mutates the core
          const proceeds = BigInt(r.proceeds);
          if (proceeds > before) throw Error('insolvent — proceeds exceed reserve'); // invariant guard
          atomicRearrange(zcf, harden([[reserveOf(op.feedId), seat, { Reserve: ist(proceeds) }, { Proceeds: ist(proceeds) }]]));
          seat.exit();
          return harden({ ok: true, feedId: op.feedId, boughtBack: r.boughtBack, proceeds: r.proceeds, supply: r.supply, reserve: String(reserveVal(op.feedId)) });
        } catch (err) { return fail(seat, err); }
      }, 'sell feed position'),

      // FILL A BEARER SELL LISTING (#82/11) — the SECONDARY market: Bob gives Capital, Alice's positions move to him,
      // and her IST lands at the address SHE SIGNED into the listing. Two signatures are verified in the core (hers
      // over the terms, his over the accept), so neither side is bound to terms they did not sign and no relay or
      // central key is in the loop.
      //
      // OFFER SAFETY IS THE ORDERING. The core takes `pay` and calls it AFTER verifying everything and BEFORE moving
      // a single share, so an unprovisioned payout address — the failure that silently refunded every priced cap
      // earlier this week — aborts with nothing moved. That is why the payout is NOT best-effort here as it is in
      // `buyPosition`: there the reserve leg already gave the buyer what they paid for, whereas here the payment IS
      // the entire consideration for the shares.
      //
      // Nothing touches `reserveOf` — a secondary trade mints and burns nothing, so supply, reserve and therefore NAV
      // are untouched by construction. Overpayment stays in the seat and returns to the buyer on exit.
      makeFillListingInvitation: () => zcf.makeInvitation(async (seat, offerArgs) => {
        try {
          const raw = (offerArgs && offerArgs.listing) || {};
          const listing = typeof raw === 'string' ? JSON.parse(raw) : raw;
          const feedId = listing && listing.feedId;
          const buyer = offerArgs && offerArgs.buyer;
          const q = BigInt((offerArgs && offerArgs.q) || 0);
          const priceMicro = BigInt((offerArgs && offerArgs.priceMicro) || 0);
          if (!feedId || !buyer || q <= 0n) throw Error('offerArgs { listing, buyer, q>0, priceMicro } required');
          const total = q * priceMicro;
          const given = seat.getProposal().give.Capital.value;
          if (given < total) throw Error(`underpaid: need ${total}, gave ${given}`);

          const r = await core.fillListing({
            feedId, listing, buyer, q, priceMicro, buyerSig: offerArgs.buyerSig, now: offerArgs.now,
            // Resolve the facet and move the money here. A throw from either aborts the whole fill with the ledger
            // untouched, which is the guarantee the row's "atomic and on-chain (Zoe offer-safe)" asks for.
            pay: async ({ amount, to }) => {
              const facet = await depositFacetFor(to); // unprovisioned payee → throws → nothing has moved
              const { zcfSeat: payout } = zcf.makeEmptySeatKit();
              atomicRearrange(zcf, harden([[seat, payout, { Capital: ist(BigInt(amount)) }]]));
              try {
                const pmt = await withdrawFromSeat(zcf, payout, harden({ Capital: ist(BigInt(amount)) }));
                await E(facet).receive(pmt.Capital);
              } finally { if (!payout.hasExited()) payout.exit(); }
            },
          });
          seat.exit(); // any overpayment (given - total) returns to the buyer
          return harden({ ok: true, feedId, seller: r.seller, buyer, filled: r.filled, paid: r.pay, payTo: r.payTo, remaining: r.remaining, supply: r.supply, reserve: String(reserveVal(feedId)) });
        } catch (err) { return fail(seat, err); }
      }, 'fill bearer sell listing', undefined, buyShape),

      /** How much of a bearer listing is already taken — so a surface can say "12 of 50 left" without guessing. */
      listingFilled: (id, nonce) => core.listingFilled(id, nonce),

      // SIGNED NO-VALUE OPS (wrapFeed / unwrapFeed) — the relay drives these as an empty-proposal offer carrying
      // offerArgs.payload (the signed op JSON). wrap is owner-signed; unwrap is controlling-holder-signed. unwrap
      // fires onSettle → the single settlement node the worker turns into ONE registry transfer.
      makeFeedOpInvitation: () => zcf.makeInvitation(async (seat, offerArgs) => {
        try {
          seat.exit();
          const raw = (offerArgs && offerArgs.payload) || {};
          const op = typeof raw === 'string' ? JSON.parse(raw) : raw;
          if (op.op === 'wrapFeed') return harden(await core.wrapFeed(op));
          if (op.op === 'unwrapFeed') return harden(await core.unwrapFeed(op));
          throw Error(`unknown feed-market op ${op.op}`);
        } catch (err) { if (!seat.hasExited()) seat.exit(err); return harden({ ok: false, reason: String((err && err.message) || err) }); }
      }, 'feed-market op'),
    }),
  });
};
harden(start);
