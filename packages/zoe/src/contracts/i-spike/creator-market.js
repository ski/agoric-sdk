// @ts-check
/**
 * creator-market — the singleton FACTORY for ADR 0032/0034 creator-investment markets (the deploy shape, like
 * lendingRegistry/royaltyMarket: ONE Zoe instance manages N markets as internal state). Shares are a REGISTRY
 * LEDGER — balances keyed by holder pubkey, moved by SIGNED ops (the same model as loans/claims, ADR 0011/0022:
 * "authority is a held capability"), NOT ERTP. IST value moves stay offer-safe inside Zoe (a per-market reserve
 * seat). Reuses the proven curve-math + cap-verify modules unchanged; the curve/NAV/Invariant-6/solvency logic
 * and the in-vat investable/group-mandate membrane are identical to the single-market spikes.
 *
 * Issuers:     { Capital: <IST issuer> }
 * privateArgs: { namesByAddress }   — resolve <address> → depositFacet for the creator + lineage payouts.
 */
import { Far, E } from '@endo/far';
import { AmountMath } from '@agoric/ertp';
import { atomicRearrange, withdrawFromSeat } from '../../contractSupport/index.js';
import { costOf, splitOf, navProceeds } from './curve-math.js';
import { verifyInvestableCap, verifyGroupMandate, verifySig, revokeMsg, canon, speaksForCreator } from './cap-verify.js';

const te = new TextEncoder();

export const start = async (zcf, privateArgs) => {
  const { Capital: istBrand } = zcf.getTerms().brands;
  const { namesByAddress, storageNode, timerService, monetaryPolicy } = privateArgs; // storageNode optional (vstorage root); timerService → §F soft-lock expiry
  // ADR 0032 §F soft-lock — the chain timestamp (deterministic; same pattern as lending-contract). Absent timer
  // (older deploy) ⇒ 0, which disables time-based locking (doClaimListing refuses). Native unit = seconds on-chain.
  const nowT = async () => { if (!timerService) return 0; const t = await E(timerService).getCurrentTimestamp(); return Number(t && typeof t === 'object' ? t.absValue : t); };
  const LOCK_TTL = 120; // a claimed listing is reserved for the claimer for 120s — long enough to complete the fill, short enough not to grief
  const depositFacetFor = (a) => E(namesByAddress).lookup(a, 'depositFacet');
  const ist = (v) => AmountMath.make(istBrand, v);

  const markets = new Map(); // marketId -> market entry (internal state; never handed out)
  const usedNonces = new Set(); // signed-op replay guard (redeem / transfer)

  const get = (id) => { const m = markets.get(id); if (!m) throw Error(`no market ${id}`); return m; };
  const reserveValue = (m) => { const a = m.reserve.getCurrentAllocation().Reserve; return a ? a.value : 0n; };
  const navMicro = (m) => (m.supply > 0n ? (reserveValue(m) * 1000000n) / m.supply : 0n);
  // ADR 0033 §Amendment — the largest single holder's share of supply (basis points), ANONYMOUS: a 13D-style
  // concentration signal that reveals THAT a whale exists, never WHO (no pubkey, no holder count). 0 if empty.
  const topHolderBps = (m) => { if (m.supply <= 0n) return 0n; let mx = 0n; for (const v of m.balances.values()) if (v > mx) mx = v; return (mx * 10000n) / m.supply; };
  // ADR 0033 §Amendment (Form-4 analog) — the CREATOR's own stake in her market, as a % of supply (basis points),
  // disclosed only if she has DECLARED her position pubkey (m.creatorPos). Null = not disclosed / no self-invest.
  const creatorStakeBps = (m) => { if (!m.creatorPos || m.supply <= 0n) return null; return ((m.balances.get(m.creatorPos) || 0n) * 10000n) / m.supply; };
  const params = (m) => ({ P0: m.P0, K: m.K, RBP: m.RBP });
  const SECONDARY_ROYALTY_BP = 500n; // ADR 0032 §C — 5% secondary-trade royalty to creator + lineage (a per-market param later)

  // publish a market's PUBLIC state to vstorage (published.moimoiMarket.markets.<id>) so the worker can read
  // NAV/supply/reserve without a contract call — exactly how lendingRegistry publishes loans. Best-effort.
  const safe = (id) => String(id).replace(/[^a-zA-Z0-9_-]/g, '_');
  const marketsNodeP = storageNode ? E(storageNode).makeChildNode('markets') : null;
  const publish = async (id, m) => {
    if (!marketsNodeP) return;
    try { const c = await E(await marketsNodeP).makeChildNode(safe(id)); await E(c).setValue(JSON.stringify({ supply: String(m.supply), reserve: String(reserveValue(m)), navMicro: String(navMicro(m)), p0: String(m.P0), k: String(m.K), reserveBp: String(m.RBP), opSeq: String(m.opSeq), topHolderBps: String(topHolderBps(m)), creatorStakeBps: (() => { const cs = creatorStakeBps(m); return cs === null ? null : String(cs); })(), group: !!m.groupMandate, members: m.groupMandate ? (m.members || []).length : 0, listings: liveListings(m).length, open: (() => { try { checkOpen(m); return true; } catch { return false; } })(), pending: Object.fromEntries([...m.pending].map(([k, v]) => [k, String(v)])) })); } catch { /* projection best-effort */ }
  };
  // ADR 0032 §F (Inc 3, lazy hygiene) — the listings a seller can STILL back (balance ≥ the listed q). A griefer
  // can't poison the board by listing then redeeming/transferring the shares away: an unbackable listing is hidden
  // here (the fill would reject on the balance check anyway, so this just spares a browser a doomed tx). The Map
  // keeps the entry (a transient dip can recover), so this is a FILTER, not a delete — it re-appears if the seller
  // re-acquires the shares. Re-evaluated on every projection write, so redeem/transfer drop a now-stale listing.
  // SEALED listings (§F targeted matching) pass through unfiltered — the contract can't see their q to check
  // backing (terms are encrypted); the fill re-verifies the decrypted sell-sig + balance, so an unbackable sealed
  // listing simply fails at fill (the chosen buyer, not a random griefer, is the only one who'd attempt it).
  const liveListings = (m) => [...m.listings.values()].filter((l) => l.op === 'sealed' || (m.balances.get(l.seller) || 0n) >= BigInt(l.q));
  // ADR 0032 §F — the on-chain listing board: publish the market's OPEN (backable) signed listings to a child node
  // (published.moimoiMarket.markets.<id>.listings) so any buyer can browse + fill bearer-style, no out-of-band
  // hand-off. Privacy: each entry carries only the seller's PER-MARKET position pubkey (ADR 0030/0032 §F), never
  // an account identity. The embedded sell-signature IS the bearer authority; the board only makes it findable.
  const publishListings = async (id, m) => {
    if (!marketsNodeP) return;
    try {
      const now = await nowT();
      // annotate each live listing with an ACTIVE soft-lock (§F) so the board can show "reserved (until/by)" —
      // view-only fields; a fill ignores them (the sig covers only the listing's own fields).
      const annotated = liveListings(m).map((l) => { const lk = m.locks.get(l.nonce); return lk && lk.exp > now ? { ...l, lockedUntil: lk.exp, lockedBy: lk.by } : l; });
      const c = await E(await E(await marketsNodeP).makeChildNode(safe(id))).makeChildNode('listings');
      await E(c).setValue(JSON.stringify(annotated));
    } catch { /* projection best-effort */ }
  };

  // the market-open membrane (ADR 0032 §8 / ADR 0034) — a group mandate OR a single investable cap, verified in-vat.
  const checkOpen = (m) => {
    if (m.groupMandate) { const v = verifyGroupMandate(m.groupMandate, { members: m.members, aePub: m.creatorPub, revoked: m.revoked }); if (!v.ok) throw Error(`market not open: ${v.reason}`); return; }
    if (m.investableCap) { const v = verifyInvestableCap(m.investableCap, { creatorPub: m.creatorPub, revoked: m.revoked, deviceAuth: m.deviceAuth }); if (!v.ok) throw Error(`market not open: ${v.reason}`); return; }
    // un-gated (demo) markets stay open
  };
  const opOk = (pub, op, sig) => { if (!sig || !pub) return false; return verifySig(pub, te.encode(canon(op)), sig); };
  // #73/13,14,18 — DOES THIS SIGNATURE SPEAK FOR `principal`? Either `principal` (the account key) signed it directly
  // (web), OR a device did and PRESENTS a device-auth chain that roots in `principal` and names that device (desktop,
  // ADR 0076). The device's pubkey is the leaf's `aud` in the presented chain — we verify the op sig against THAT, then
  // let speaksForCreator gate whether the chain authorises it. This is the same delegation market-OPEN already accepts;
  // declare-stake / close / group-exit checked only `opOk(principal,…)`, so no linked desktop device could ever run
  // them (measured: declare-stake 409, creatorStakeBps stayed null — the device-key sig failed against the account key).
  const sigSpeaksFor = (principal, op, sig, deviceAuth) => {
    if (opOk(principal, op, sig)) return true;                 // web: the account key itself signed
    if (!Array.isArray(deviceAuth) || deviceAuth.length === 0) return false;
    const leaf = deviceAuth[deviceAuth.length - 1];
    const devicePub = leaf && leaf.claims && leaf.claims.aud;
    if (!devicePub || !opOk(devicePub, op, sig)) return false; // the presented device actually signed this op
    return speaksForCreator(devicePub, { creatorPub: principal, deviceAuth, now: 0 }).ok; // …and may act for `principal`
  };
  // opSeq: a monotonic per-market ledger-op counter. supply/reserve already make invest/redeem/routeIncome
  // observable in the projection; a transfer is NAV-neutral (supply/reserve unchanged), so the worker confirms
  // it by watching opSeq tick. Privacy-safe: it reveals THAT an op landed, never who-holds-what.
  const credit = (m, holder, q) => { m.balances.set(holder, (m.balances.get(holder) || 0n) + q); m.opSeq += 1n; };
  const debit = (m, holder, q) => { const b = m.balances.get(holder) || 0n; if (b < q) throw Error('insufficient shares'); m.balances.set(holder, b - q); m.opSeq += 1n; };
  const fail = (seat, err) => { if (!seat.hasExited()) seat.exit(err); return harden({ ok: false, reason: String((err && err.message) || err) }); };

  /** Open a per-creator market. The investable cap (or group mandate) must verify — you can't open a market you
   *  haven't authorized. The market is internal state with its own reserve seat + share ledger. */
  const openMarket = (spec) => {
    const { marketId } = spec;
    if (!marketId) throw Error('marketId required');
    if (markets.has(marketId)) throw Error('market exists');
    const { zcfSeat: reserve } = zcf.makeEmptySeatKit();
    const m = {
      // #160 — `pending`: shares transferred TO an account pub but not yet CLAIMED onto the recipient's per-market
      // position pub. A sender can't target the recipient's position key (a private seed derivation), so a P2P transfer
      // parks the shares under the recipient's ACCOUNT pub here; the recipient later claims them onto their position pub.
      reserve, supply: 0n, balances: new Map(), pending: new Map(), revoked: new Set(), opSeq: 0n, listings: new Map(), locks: new Map(),
      P0: BigInt(spec.p0), K: BigInt(spec.k), RBP: BigInt(spec.reserveBp),
      lineage: spec.lineage || [], lineageBps: (spec.lineage || []).map((l) => BigInt(l.bp)),
      creatorAddress: spec.creatorAddress, creatorPub: spec.creatorPub,
      investableCap: spec.investableCap, members: spec.members, groupMandate: spec.groupMandate,
      // ADR 0076 (#155) — the chain proving a DEVICE speaks for this creator, kept with the cap and re-verified on
      // every `checkOpen`, so revoking the device link revokes its authority here too. The edition market has done
      // this since #74/1; without it a desktop-signed investable cap can never root, and every desktop creator's
      // market open was refused with "not rooted in the creator".
      deviceAuth: spec.deviceAuth,
      navInit: BigInt(spec.navInit ?? 1_000_000n), creatorPos: null,
    };
    checkOpen(m); // refuse to open without a valid cap/mandate
    markets.set(marketId, m);
    void publish(marketId, m);
    return harden({ ok: true, marketId });
  };

  // TRANSFER shares peer-to-peer (#160) — the holder (a POSITION pub) SIGNS { holder, market, nonce, op:'transfer',
  // q, to } where `to` is the recipient's ACCOUNT pub. Debits the sender's position balance and PARKS the shares in
  // `pending[to]` — the sender cannot compute the recipient's per-market position key, so the recipient must claim.
  const doTransfer = (id, { holder, to, q: q0, nonce, sig }) => {
    const m = get(id); const q = BigInt(q0 || 0);
    if (q <= 0n) throw Error('q > 0 required');
    if (!holder || !to || !nonce || !sig) throw Error('holder, to, nonce, sig required');
    if (usedNonces.has(nonce)) throw Error('replay');
    if (!opOk(holder, { holder, market: id, nonce, op: 'transfer', q: Number(q), to }, sig)) throw Error('bad signature');
    debit(m, holder, q); m.pending.set(to, (m.pending.get(to) || 0n) + q); m.opSeq += 1n; usedNonces.add(nonce);
    void publish(id, m); void publishListings(id, m); // NAV-neutral (opSeq ticks → confirmable); re-project the board (§F hygiene: a listing the transferor can no longer back drops off)
    return harden({ ok: true, from: holder, to, q, pending: true });
  };

  // CLAIM a pending transfer (#160) — the recipient binds the shares parked under their ACCOUNT pub onto their own
  // per-market POSITION pub. Signs { holder, market, nonce, op:'claimTransfer', forAccount } with the POSITION key
  // (proves they hold it), and presents a `binding` proving the account `forAccount` authorises `holder` — the account
  // key directly (web), or a device speaking for it via `deviceAuth` (desktop). `sigSpeaksFor` gates it exactly as the
  // creator-stake/revoke ops do, so a stranger holding a random position key cannot claim someone else's pending shares.
  const doClaimTransfer = (id, { holder, forAccount, nonce, sig, binding, deviceAuth }) => {
    const m = get(id);
    if (!holder || !forAccount || !nonce || !sig || !binding) throw Error('holder, forAccount, nonce, sig, binding required');
    if (usedNonces.has(nonce)) throw Error('replay');
    if (!opOk(holder, { holder, market: id, nonce, op: 'claimTransfer', forAccount }, sig)) throw Error('bad claim signature');
    // The account (or a device speaking for it) must attest that THIS position pub is its claimer for THIS market.
    if (!sigSpeaksFor(forAccount, { op: 'bindPosition', market: id, positionPub: holder }, binding, deviceAuth)) throw Error('binding does not prove this position belongs to the recipient account');
    const bal = m.pending.get(forAccount) || 0n;
    if (bal <= 0n) throw Error('no pending shares for this account');
    m.pending.delete(forAccount); credit(m, holder, bal); usedNonces.add(nonce);
    void publish(id, m); void publishListings(id, m);
    return harden({ ok: true, claimed: bal, to: holder, forAccount });
  };

  // PUBLISH a signed bearer listing to the on-chain board (ADR 0032 §F). Discovery only — the listing's embedded
  // sell-signature is the bearer authority; the contract verifies it's REAL (valid sig + the seller actually holds
  // q) before making it findable, so the board never advertises a forged or unbacked offer. The nonce is NOT
  // consumed here (it is the listing's id, used to fill/cancel) — only filling/cancelling retires it.
  const doPublishListing = (listing) => {
    const { seller, market: id, nonce, q: q0, minPrice, payoutAddress, sig } = listing || {};
    const m = get(id);
    const q = BigInt(q0 || 0);
    if (q <= 0n) throw Error('q > 0 required');
    if (!seller || !nonce || !sig || !payoutAddress) throw Error('seller, nonce, sig, payoutAddress required');
    if (usedNonces.has(nonce)) throw Error('nonce already used'); // already filled (or spent by another signed op)
    if (m.listings.has(nonce)) throw Error('already listed');
    if (!opOk(seller, { seller, market: id, nonce, op: 'sell', q: Number(q), minPrice: String(minPrice), payoutAddress }, sig)) throw Error('bad listing signature');
    if ((m.balances.get(seller) || 0n) < q) throw Error('seller has insufficient shares');
    m.listings.set(nonce, harden({ seller, market: id, nonce, op: 'sell', q: Number(q), minPrice: String(minPrice), payoutAddress, sig }));
    void publishListings(id, m); void publish(id, m);
    return harden({ ok: true, nonce });
  };

  // PUBLISH a SEALED listing (ADR 0032 §F — targeted private matching). The seller seals a normal signed listing
  // to a CHOSEN buyer's enc key off-contract; the board stores only the opaque `blob`. The contract CANNOT verify
  // the terms (q/minPrice are encrypted), so it verifies the seller's AUTHORSHIP signature over
  // {op:'sealed',market,nonce,blob} — the board isn't spammable and only the seller can cancel — and stores it.
  // Term + balance verification happens at FILL (makeShareBuyInvitation re-checks the DECRYPTED sell-sig + balance),
  // so the buyer is protected. `seller` is the per-market position pubkey (clear, unlinkable — same exposure as a
  // bearer listing); the recipient + terms stay sealed. The nonce is shared with the inner listing, so a fill
  // (which consumes that nonce + deletes m.listings[nonce]) removes this sealed entry too.
  const doPublishSealedListing = ({ market: id, nonce, seller, blob, sig }) => {
    const m = get(id);
    if (!seller || !nonce || !sig || !blob) throw Error('seller, nonce, sig, blob required');
    if (usedNonces.has(nonce)) throw Error('nonce already used');
    if (m.listings.has(nonce)) throw Error('already listed');
    if (!opOk(seller, { op: 'sealed', market: id, nonce, blob }, sig)) throw Error('bad sealed-listing signature');
    m.listings.set(nonce, harden({ op: 'sealed', market: id, nonce, seller, blob, sig }));
    void publishListings(id, m); void publish(id, m);
    return harden({ ok: true, nonce });
  };

  // CANCEL a published listing — the seller signs { seller, market, nonce, op:'cancel' }. Only the original lister
  // (the signer rooted as the listing's `seller` pubkey) may pull it; the nonce stays unconsumed (never sold).
  const doCancelListing = (id, { seller, nonce, sig }) => {
    const m = get(id);
    const l = m.listings.get(nonce);
    if (!l) throw Error('no such listing');
    if (seller !== l.seller) throw Error('canceller is not the seller');
    if (!opOk(seller, { seller, market: id, nonce, op: 'cancel' }, sig)) throw Error('bad cancel signature');
    m.listings.delete(nonce); m.locks.delete(nonce);
    void publishListings(id, m); void publish(id, m);
    return harden({ ok: true, nonce });
  };

  // CLAIM a listing (ADR 0032 §F soft-lock) — a buyer RESERVES a listing for LOCK_TTL seconds so a near-simultaneous
  // second buyer can't race them to the fill. The buyer signs { market, nonce, op:'claim', buyer } with their
  // per-market position key (the same `buyer` they'll fill with). Honoured only while unexpired; a fill by anyone
  // ELSE is refused until then (makeShareBuyInvitation checks it). Advisory UX on top of first-fill-wins — never a
  // safety mechanism (the contract is still atomic), and it cannot lock a listing the claimer can't see.
  const doClaimListing = async ({ market: id, nonce, buyer, sig }) => {
    const m = get(id);
    if (!buyer || !nonce || !sig) throw Error('buyer, nonce, sig required');
    if (!timerService) throw Error('locking unavailable (no timer)');
    if (!m.listings.has(nonce)) throw Error('no such listing');
    if (!opOk(buyer, { market: id, nonce, op: 'claim', buyer }, sig)) throw Error('bad claim signature');
    const now = await nowT();
    const cur = m.locks.get(nonce);
    if (cur && cur.exp > now && cur.by !== buyer) throw Error(`listing is reserved by another buyer (until ${cur.exp})`);
    const exp = now + LOCK_TTL;
    m.locks.set(nonce, { by: buyer, exp });
    void publishListings(id, m);
    return harden({ ok: true, nonce, lockedUntil: exp });
  };

  // CLOSE the market: the creator (or a member, ADR 0034 exit) signs { op:'revokeMarket', cap }. Redeem stays
  // open (the perpetual floor); the reserve is untouched (exit moves zero reserve, NAV non-decreasing).
  // DECLARE the creator's own stake (ADR 0033 §Amendment / Form-4): the creator signs { market, op:'creatorStake',
  // pos } with her ACCOUNT key, linking her per-market position pubkey so the projection can publish its balance.
  // Opt-in transparency — without it, her position stays unlinkable like any holder's (ADR 0030/0032 §F).
  const doDeclareCreatorStake = (id, { pos, sig, deviceAuth }) => {
    const m = get(id);
    if (!pos) throw Error('pos required');
    // #73/13 — was `opOk(m.creatorPub,…)`, which a linked desktop device (signing with its device key) can never
    // satisfy. `sigSpeaksFor` accepts the account key directly OR a presented device-auth chain rooting in it.
    if (!sigSpeaksFor(m.creatorPub, { market: id, op: 'creatorStake', pos }, sig, deviceAuth)) throw Error('bad creator-stake signature');
    m.creatorPos = pos; void publish(id, m);
    return harden({ ok: true, pos });
  };

  const doRevoke = (id, { capId, sig, by, deviceAuth }) => {
    const m = get(id);
    // `by` names WHICH principal is revoking (the creator on a solo close, ADR 0032; or a departing member on a group
    // exit, ADR 0034). It is an ACCOUNT key either way — the authority being exercised belongs to that account.
    const signer = by || m.creatorPub;
    const target = capId || (m.investableCap && m.investableCap.id);
    if (!target) throw Error('un-gated market — nothing to revoke');
    if (signer !== m.creatorPub && !(Array.isArray(m.members) && m.members.includes(signer))) throw Error('revoker is not the creator or a member');
    // #73/14,18 — was `verifySig(signer, …)`, unsatisfiable from a linked desktop device. `sigSpeaksFor` accepts the
    // signer's account key directly OR a device-auth chain the caller PRESENTS that roots in `signer` and names the
    // device that signed. The chain must root in `signer` (this exact creator/member), so one member cannot revoke as
    // another — the delegation is per-principal, exactly as it is for market-open.
    if (!sigSpeaksFor(signer, { cap: target, op: 'revokeMarket' }, sig, deviceAuth)) throw Error('bad revoke signature');
    m.revoked.add(target); void publish(id, m);
    return harden({ ok: true });
  };

  return harden({
    publicFacet: Far('creatorMarket', {
      openMarket,
      getState: (id) => { const m = get(id); return harden({ supply: m.supply, reserve: reserveValue(m), navMicro: navMicro(m), p0: m.P0, k: m.K, reserveBp: m.RBP, opSeq: m.opSeq, topHolderBps: topHolderBps(m), creatorStakeBps: creatorStakeBps(m), listings: BigInt(liveListings(m).length) }); },
      quote: (id, q) => { const m = get(id); return costOf(reserveValue(m), m.supply, BigInt(q), params(m)); },
      navMicro: (id) => navMicro(get(id)),
      balanceOf: (id, holder) => (get(id).balances.get(holder) || 0n),
      isOpen: (id) => { try { checkOpen(get(id)); return true; } catch { return false; } },

      // INVEST — give Capital (offer-safe), credit `holder` q shares in the ledger. Paying IST is the auth.
      // (the maker is called arg-less by Zoe; the market id + params ride in offerArgs.)
      makeInvestInvitation: () => zcf.makeInvitation(async (seat, offerArgs) => {
        try {
          const m = get(offerArgs && offerArgs.market); checkOpen(m);
          const holder = offerArgs && offerArgs.holder; const q = BigInt((offerArgs && offerArgs.q) || 0);
          if (!holder) throw Error('offerArgs.holder required');
          if (q <= 0n) throw Error('q > 0 required');
          const cost = costOf(reserveValue(m), m.supply, q, params(m));
          const { toReserve, toLineage, toCreator } = splitOf(cost, m.RBP, m.lineageBps);
          const { zcfSeat: payout } = zcf.makeEmptySeatKit();
          atomicRearrange(zcf, harden([
            [seat, m.reserve, { Capital: ist(toReserve) }, { Reserve: ist(toReserve) }],
            [seat, payout, { Capital: ist(cost - toReserve) }],
          ]));
          seat.exit();
          m.supply += q; credit(m, holder, q);
          void publish(offerArgs.market, m); // publish the funded state FIRST — the invest is done; payouts are follow-up
          // creator/lineage payouts are BEST-EFFORT (like royalty-market): an unprovisioned/failed payee must NOT
          // unwind the investor's funded position. A failed payee leaves its cut in the payout seat (recoverable).
          const dests = [{ address: m.creatorAddress, value: toCreator }, ...m.lineage.map((l, i) => ({ address: l.address, value: toLineage[i] }))].filter((d) => d.value > 0n);
          for (const d of dests) {
            try { const p = await withdrawFromSeat(zcf, payout, harden({ Capital: ist(d.value) })); await E(depositFacetFor(d.address)).receive(p.Capital); }
            catch { /* payee unprovisioned / deposit failed — cut stays in the payout seat, the invest stands */ }
          }
          if (!payout.hasExited()) payout.exit();
          return harden({ ok: true, invested: cost, shares: q, holder, supply: m.supply, reserve: reserveValue(m) });
        } catch (err) { return fail(seat, err); }
      }, 'invest'),

      // REDEEM — the holder SIGNS { holder, market, nonce, op:'redeem', q }; want Proceeds (IST from the reserve).
      makeRedeemInvitation: () => zcf.makeInvitation(async (seat, offerArgs) => {
        try {
          const id = offerArgs && offerArgs.market;
          const m = get(id);
          const { holder, nonce, sig } = offerArgs || {}; const q = BigInt((offerArgs && offerArgs.q) || 0);
          if (q <= 0n) throw Error('q > 0 required');
          if (!holder || !nonce || !sig) throw Error('holder, nonce, sig required');
          if (usedNonces.has(nonce)) throw Error('replay');
          if (!opOk(holder, { holder, market: id, nonce, op: 'redeem', q: Number(q) }, sig)) throw Error('bad signature');
          debit(m, holder, q); // checks balance
          const proceeds = navProceeds(q, reserveValue(m), m.supply); // floor ⇒ proceeds ≤ reserve (solvency)
          atomicRearrange(zcf, harden([[m.reserve, seat, { Reserve: ist(proceeds) }, { Proceeds: ist(proceeds) }]]));
          seat.exit();
          usedNonces.add(nonce); m.supply -= q;
          void publish(id, m); void publishListings(id, m); // §F hygiene: redeeming below a listed qty drops that stale listing off the board
          return harden({ ok: true, redeemed: q, proceeds, holder, supply: m.supply, reserve: reserveValue(m) });
        } catch (err) { return fail(seat, err); }
      }, 'redeem'),

      // ROUTE INCOME — give Income (IST) → reserve. One-way; raises NAV for all holders.
      makeRouteIncomeInvitation: () => zcf.makeInvitation(async (seat, offerArgs) => {
        try {
          const id = offerArgs && offerArgs.market;
          const m = get(id);
          const amt = seat.getProposal().give.Income.value;
          if (amt <= 0n) throw Error('Income > 0 required');
          // Invariant-6 guard: income into a 0-supply market would orphan the reserve — navMicro reads 0 at
          // supply 0, so the next single-share buyer pays the bare curve price yet inherits the whole reserve
          // (instant arbitrage). No holders ⇒ nobody to credit; route via openMarket/invest first, or tender.
          if (m.supply <= 0n) throw Error('no shares outstanding — income has no holders to credit');
          atomicRearrange(zcf, harden([[seat, m.reserve, { Income: ist(amt) }, { Reserve: ist(amt) }]]));
          seat.exit();
          void publish(id, m);
          return harden({ ok: true, routed: amt, reserve: reserveValue(m) });
        } catch (err) { return fail(seat, err); }
      }, 'routeIncome'),

      // TENDER (ADR 0034, NAV-par) — give Capital X, credit `holder` X/NAV shares at par (NAV unchanged).
      makeTenderInvitation: () => zcf.makeInvitation(async (seat, offerArgs) => {
        try {
          const id = offerArgs && offerArgs.market;
          const m = get(id); checkOpen(m);
          const holder = offerArgs && offerArgs.holder; if (!holder) throw Error('offerArgs.holder required');
          const X = seat.getProposal().give.Capital.value; if (X <= 0n) throw Error('Capital > 0 required');
          const newShares = m.supply > 0n ? (X * m.supply) / reserveValue(m) : X / m.navInit;
          if (newShares <= 0n) throw Error('tender below one share at par');
          atomicRearrange(zcf, harden([[seat, m.reserve, { Capital: ist(X) }, { Reserve: ist(X) }]]));
          seat.exit();
          m.supply += newShares; credit(m, holder, newShares);
          void publish(id, m);
          return harden({ ok: true, tendered: X, shares: newShares, holder, supply: m.supply, reserve: reserveValue(m) });
        } catch (err) { return fail(seat, err); }
      }, 'tender'),

      // SWAP (ADR 0032 §C — priced secondary) — a buyer FILLS a seller's signed bearer listing: give Capital
      // (≥ the listing's minPrice), the seller's q shares move to the buyer's per-market pubkey (ledger), the
      // seller is paid at their SIGNED payout address, and a secondary royalty (SECONDARY_ROYALTY_BP) goes to
      // creator + lineage (ADR 0011 split). The RESERVE is UNTOUCHED — this is a holder-to-holder trade, not a
      // mint — so NAV/solvency are unaffected (§C corridor; arbitrage bounds the price to [NAV, curve]).
      makeShareBuyInvitation: () => zcf.makeInvitation(async (seat, offerArgs) => {
        try {
          const { listing, buyer } = offerArgs || {};
          const { seller, market: id, nonce, q: q0, minPrice, payoutAddress, sig } = listing || {};
          const m = get(id); // NOT checkOpen — a holder may sell a position in a CLOSED market too (redeem stays open)
          const q = BigInt(q0 || 0);
          if (q <= 0n) throw Error('q > 0 required');
          if (!seller || !buyer || !nonce || !sig || !payoutAddress) throw Error('seller, buyer, nonce, sig, payoutAddress required');
          if (usedNonces.has(nonce)) throw Error('replay');
          // the seller SIGNED the listing (the bearer authority): { seller, market, nonce, op:'sell', q, minPrice, payoutAddress }
          if (!opOk(seller, { seller, market: id, nonce, op: 'sell', q: Number(q), minPrice: String(minPrice), payoutAddress }, sig)) throw Error('bad listing signature');
          if ((m.balances.get(seller) || 0n) < q) throw Error('seller has insufficient shares');
          // ADR 0032 §F soft-lock: if this listing is currently reserved by ANOTHER buyer, refuse (until expiry). The
          // claimer's own fill passes; an expired lock is ignored. Advisory only — the swap itself stays first-come.
          const lk = m.locks.get(nonce);
          if (lk && lk.by !== buyer && lk.exp > (await nowT())) throw Error('listing is reserved by another buyer — try again shortly');
          const paid = seat.getProposal().give.Capital.value;
          if (paid < BigInt(minPrice)) throw Error('price below the seller minimum');
          const minBurn = monetaryPolicy ? BigInt(await E(monetaryPolicy).requiredBurn(paid)) : 0n;
          const afterBurn = minBurn > 0n && minBurn < paid ? paid - minBurn : paid;
          // secondary royalty: a cut of the price to creator + lineage; the rest to the seller. RBP 0 ⇒ NO reserve cut.
          const royalty = (afterBurn * SECONDARY_ROYALTY_BP) / 10000n;
          const { toLineage, toCreator } = splitOf(royalty, 0n, m.lineageBps);
          const toSeller = afterBurn - royalty;
          const { zcfSeat: payout } = zcf.makeEmptySeatKit();
          atomicRearrange(zcf, harden([[seat, payout, { Capital: ist(paid) }]])); // escrow the whole price; reserve untouched
          seat.exit();
          if (monetaryPolicy && minBurn > 0n && minBurn < paid) {
            try {
              const burnP = await withdrawFromSeat(zcf, payout, harden({ Capital: ist(minBurn) }));
              await E(monetaryPolicy).burnPayment(burnP.Capital);
            } catch { /* burn failure leaves cut in payout */ }
          }
          debit(m, seller, q); credit(m, buyer, q); usedNonces.add(nonce);
          m.listings.delete(nonce); m.locks.delete(nonce); // drop the filled listing + its soft-lock from the projection (no-op for off-board bearer fills)
          void publish(id, m); void publishListings(id, m);
          // pay the seller FIRST (their payout address rides in the SIGNED listing), then the royalty; best-effort like
          // invest — an unprovisioned payee leaves its cut in the payout seat (recoverable), the swap stands.
          const dests = [{ address: payoutAddress, value: toSeller }, { address: m.creatorAddress, value: toCreator }, ...m.lineage.map((l, i) => ({ address: l.address, value: toLineage[i] }))].filter((d) => d.value > 0n);
          for (const d of dests) {
            try { const p = await withdrawFromSeat(zcf, payout, harden({ Capital: ist(d.value) })); await E(depositFacetFor(d.address)).receive(p.Capital); }
            catch { /* payee unprovisioned — cut stays in the payout seat (recoverable); the swap stands */ }
          }
          if (!payout.hasExited()) payout.exit();
          return harden({ ok: true, q, seller, buyer, paid, royalty, toSeller });
        } catch (err) { return fail(seat, err); }
      }, 'shareBuy'),

      // ── SIGNED NO-VALUE OPS (openMarket / transfer / revoke) — the relay drives these as an empty-proposal
      // offer carrying `offerArgs.payload` (the signed op JSON), exactly like lendingRegistry's registry ops.
      // The authority is the cap/signature INSIDE the payload; any wallet may submit (sponsoring gas).
      makeMarketOpInvitation: () => zcf.makeInvitation(async (seat, offerArgs) => {
        try {
          seat.exit();
          const p = (offerArgs && offerArgs.payload) || {};
          const op = typeof p === 'string' ? JSON.parse(p) : p;
          if (op.op === 'openMarket') return openMarket(op.spec);
          if (op.op === 'transfer') return doTransfer(op.market, op);
          if (op.op === 'claimTransfer') return doClaimTransfer(op.market, op);
          if (op.op === 'creatorStake') return doDeclareCreatorStake(op.market, op);
          if (op.op === 'publishListing') return doPublishListing(op.listing);
          if (op.op === 'publishSealedListing') return doPublishSealedListing(op);
          if (op.op === 'claimListing') return doClaimListing(op);
          if (op.op === 'cancelListing') return doCancelListing(op.market, op);
          if (op.op === 'revoke') return doRevoke(op.market, op);
          throw Error(`unknown market op ${op.op}`);
        } catch (err) {
          /**
           * #155 — A REFUSED OP MUST REJECT, NOT RETURN A RECORD. Same fault, same fix as makeEditionOpInvitation.
           *
           * Found by driving #71/19: alice pressed "Open my market", the `mktop-…` offer reached this contract, and
           * the wallet recorded `numWantsSatisfied: 1`, NO error, `result: "UNPUBLISHED"` — while the market
           * projection never appeared. The venue polled for 59s and told her to wait and reload. `checkOpen` had
           * refused (a cap/mandate it would not accept) and the reason was structurally unreachable: `seat.exit()`
           * happens at the top of this handler, so the old catch could only return a record, and records publish as
           * `UNPUBLISHED`.
           *
           * These ops escrow nothing, so rejecting costs the caller nothing and gains the one publishable signal.
           */
          if (!seat.hasExited()) seat.exit(err);
          throw err;
        }
      }, 'market op'),

      // TRANSFER shares + CLOSE the market are signed no-value ops — plain methods (in-process callers); the
      // relay reaches them via makeMarketOpInvitation above. Logic lives in doTransfer/doRevoke (shared).
      transfer: (id, args) => doTransfer(id, args),
      declareCreatorStake: (id, args) => doDeclareCreatorStake(id, args),
      revokeMarket: (id, args) => doRevoke(id, args),
      // ADR 0032 §F — the listing board: publish / cancel a signed listing, and read the open ones (in-process
      // callers; the relay reaches publish/cancel via makeMarketOpInvitation's payload dispatch above).
      publishListing: (listing) => doPublishListing(listing),
      publishSealedListing: (args) => doPublishSealedListing(args),
      claimListing: (args) => doClaimListing(args),
      cancelListing: (id, args) => doCancelListing(id, args),
      listingsOf: (id) => harden(liveListings(get(id))),
    }),
  });
};
harden(start);
