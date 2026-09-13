// @ts-check
/**
 * income-share — ADR 0032 the per-creator income-share curve, and ADR 0031's edition curve, share ONE module:
 * a bonding curve + a glass-walled IST reserve + NAV-floor redemption + a one-way income router. This is that
 * module, as a real Zoe contract, built to be proven solvent (the load-bearing Phase-0 de-risk).
 *
 *   invest  (give Capital: IST, want Shares):   cost = Σ effectivePrice(supply..supply+q); split the IST →
 *           toReserve into the glass-walled Reserve, toCreator + toLineage out to real accounts (depositFacet);
 *           mint q Shares to the investor; supply += q.
 *   redeem  (give Shares, want Proceeds: IST):  proceeds = q · (Reserve / supply) (pro-rata NAV, floored); burn
 *           q; Reserve -= proceeds; supply -= q. Solvent by construction — proceeds ≤ Reserve, always (q ≤ supply).
 *   routeIncome (give Income: IST):             deposit into the Reserve, raising NAV for all holders. ONE-WAY in.
 *
 * effectivePrice(n) = max(curve(n), NAV/toReserve)  — ADR 0032 Invariant 6: the curve is one floor, NAV-parity
 *   is another, and minting always pays the higher, so income pushing NAV above the curve can never enable a
 *   mint-at-curve → redeem-at-NAV drain. Projected per unit across a batch (intra-batch arb closed too).
 *
 * The creator NEVER has a withdrawal right on the Reserve (invariant 3): her only IST is the toCreator split at
 * mint time. The Reserve seat is never handed out — only ever the target/source of atomicRearrange.
 *
 * Issuers:     { Capital: <IST issuer> }
 * customTerms: { p0, k, reserveBp, lineage: [{ address, bp }], creatorAddress }   (uist + basis points)
 * privateArgs: { namesByAddress }   — resolve <address> → depositFacet for the creator + lineage payouts.
 */
import { Far, E } from '@endo/far';
import { AmountMath, AssetKind } from '@agoric/ertp';
import { atomicRearrange, withdrawFromSeat } from '../../contractSupport/index.js';
import { M } from '@agoric/store';
import { costOf, splitOf, navProceeds } from './curve-math.js';
import { verifyInvestableCap, verifyGroupMandate, verifySig, revokeMsg } from './cap-verify.js';

export const start = async (zcf, privateArgs) => {
  const terms = zcf.getTerms();
  const { Capital: istBrand } = terms.brands;
  const { p0, k, reserveBp, lineage = [], creatorAddress, creatorPub, investableCap, members, groupMandate, navInit = 1_000_000n } = terms;
  const { namesByAddress } = privateArgs;
  const NAV_INIT = BigInt(navInit); // uist-per-share denomination for the first tender into an empty group reserve

  // ADR 0032 §8 / ADR 0034 — the market-open membrane: the market opens iff the creator's signed `investable`
  // cap verifies IN-CONTRACT (the same membrane loan-registry's originateFromOffer runs for a borrow mandate),
  // OR — for a GROUP account (0034) — the CO-SIGNED group mandate verifies (every member signed; the k-of-n
  // threshold-signing leak workaround). Optional for back-compat: with neither, the market is open (un-gated
  // demo). Every invest/tender re-checks + consults the revocation set, so revoking closes the market.
  const revoked = new Set();
  const checkOpen = () => {
    if (groupMandate) {
      const v = verifyGroupMandate(groupMandate, { members, aePub: creatorPub, revoked });
      if (!v.ok) throw Error(`market not open: ${v.reason}`);
      return;
    }
    if (!investableCap) return; // un-gated (back-compat / demo)
    const v = verifyInvestableCap(investableCap, { creatorPub, revoked });
    if (!v.ok) throw Error(`market not open: ${v.reason}`);
  };
  const depositFacetFor = (address) => E(namesByAddress).lookup(address, 'depositFacet');

  const P0 = BigInt(p0), K = BigInt(k), RBP = BigInt(reserveBp);
  const ist = (v) => AmountMath.make(istBrand, v);

  const sharesMint = await zcf.makeZCFMint('Shares', AssetKind.NAT);
  const { brand: sharesBrand } = sharesMint.getIssuerRecord();
  const shares = (v) => AmountMath.make(sharesBrand, v);

  const { zcfSeat: reserve } = zcf.makeEmptySeatKit(); // the glass-walled IST reserve (keyword Reserve)
  const reserveValue = () => {
    const a = reserve.getCurrentAllocation().Reserve;
    return a ? a.value : 0n;
  };
  let supply = 0n;

  // the curve/parity/cost/split math is the SHARED module (curve-math.js) — ADR 0031 editions use the same.
  const params = { P0, K, RBP };
  const costFor = (R, S, q) => costOf(R, S, q, params);
  const lineageBps = lineage.map((l) => BigInt(l.bp));

  const fail = (seat, err) => { if (!seat.hasExited()) seat.exit(err); return harden({ ok: false, reason: String((err && err.message) || err) }); };

  const investShape = M.splitRecord({ give: { Capital: M.any() }, want: { Shares: M.any() } });
  const redeemShape = M.splitRecord({ give: { Shares: M.any() } });
  const incomeShape = M.splitRecord({ give: { Income: M.any() } });

  const publicFacet = Far('incomeShare', {
    getState: () => harden({ supply, reserve: reserveValue(), p0: P0, k: K, reserveBp: RBP }),
    /** cost (uist) to mint q shares at the current state — the quote a client offers against. */
    quote: (q) => costFor(reserveValue(), supply, BigInt(q)),
    /** NAV in micro-units (reserve·1e6/supply) for exact integer comparison; 0 before any shares. */
    navMicro: () => (supply > 0n ? (reserveValue() * 1000000n) / supply : 0n),
    /** Is the market open? (the investable cap verifies + isn't revoked). */
    isOpen: () => { try { checkOpen(); return true; } catch { return false; } },
    /** Close the market: the CREATOR (single market) or a MEMBER (group — ADR 0034 unilateral exit) signs
     *  { op:'revokeMarket', cap:<capId> }; the contract verifies + revokes. For a group, revoking ANY member's
     *  cap drops the quorum so the group market closes (the member's exit). Redeem ALWAYS stays open (the
     *  perpetual NAV floor) and the reserve is untouched — so exit moves zero reserve, NAV non-decreasing. */
    revokeMarket: ({ capId, sig, by }) => {
      const signer = by || creatorPub;
      const target = capId || (investableCap && investableCap.id);
      if (!target) throw Error('un-gated market — nothing to revoke');
      if (signer !== creatorPub && !(Array.isArray(members) && members.includes(signer))) throw Error('revoker is not the creator or a member');
      if (!verifySig(signer, revokeMsg(target), sig)) throw Error('bad revoke signature');
      revoked.add(target);
      return harden({ ok: true });
    },

    /** ADR 0034 — NAV-PAR tender (the investor conversion into a group). Deposit `Capital` X (a tenderer's solo
     *  redeem proceeds) and mint X/NAV shares AT PAR — not along the curve — so the tenderer's IST claim is
     *  preserved exactly and NAV is unchanged for existing holders. The first tender into an empty group reserve
     *  uses NAV_INIT. Gated like invest (only into an open, mandate-authorized market). */
    makeTenderInvitation: () =>
      zcf.makeInvitation(async (seat) => {
        try {
          checkOpen();
          const { give } = seat.getProposal();
          const X = give.Capital.value;
          if (X <= 0n) throw Error('give Capital > 0');
          const navUist = supply > 0n ? reserveValue() / supply : NAV_INIT; // uist per share (par)
          const newShares = supply > 0n ? (X * supply) / reserveValue() : X / NAV_INIT; // X / NAV
          if (newShares <= 0n) throw Error('tender below one share at par');
          const { zcfSeat: tmp } = zcf.makeEmptySeatKit();
          sharesMint.mintGains(harden({ Shares: shares(newShares) }), tmp);
          atomicRearrange(zcf, harden([
            [seat, reserve, { Capital: ist(X) }, { Reserve: ist(X) }],
            [tmp, seat, { Shares: shares(newShares) }],
          ]));
          seat.exit();
          tmp.exit();
          supply += newShares;
          return harden({ ok: true, tendered: X, shares: newShares, navUist, supply, reserve: reserveValue() });
        } catch (err) { return fail(seat, err); }
      }, 'tender (NAV-par)', undefined, M.splitRecord({ give: { Capital: M.any() }, want: { Shares: M.any() } })),

    makeInvestInvitation: () =>
      zcf.makeInvitation(async (seat) => {
        try {
          checkOpen(); // ADR 0032 §8 — refuse to mint unless the creator's investable cap verifies + isn't revoked
          const { want } = seat.getProposal();
          const q = want.Shares.value;
          if (q <= 0n) throw Error('want Shares > 0');
          const cost = costFor(reserveValue(), supply, q);
          const { toReserve, toLineage, toCreator } = splitOf(cost, RBP, lineageBps);
          const { zcfSeat: tmp } = zcf.makeEmptySeatKit();
          const { zcfSeat: payout } = zcf.makeEmptySeatKit();
          sharesMint.mintGains(harden({ Shares: shares(q) }), tmp);
          // offer-safe + atomic: reserve-cut → Reserve, the rest → a payout seat, q Shares → the investor.
          atomicRearrange(zcf, harden([
            [seat, reserve, { Capital: ist(toReserve) }, { Reserve: ist(toReserve) }],
            [seat, payout, { Capital: ist(cost - toReserve) }],
            [tmp, seat, { Shares: shares(q) }],
          ]));
          seat.exit();
          tmp.exit();
          supply += q;
          // pay the creator + lineage their cuts to REAL accounts (bank deposit), like royalty-market.
          const dests = [{ address: creatorAddress, value: toCreator }, ...lineage.map((l, i) => ({ address: l.address, value: toLineage[i] }))].filter((d) => d.value > 0n);
          const pays = [];
          for (const d of dests) pays.push(await withdrawFromSeat(zcf, payout, harden({ Capital: ist(d.value) })));
          payout.exit();
          await Promise.all(dests.map((d, i) => E(depositFacetFor(d.address)).receive(pays[i].Capital)));
          return harden({ ok: true, invested: cost, shares: q, supply, reserve: reserveValue() });
        } catch (err) { return fail(seat, err); }
      }, 'invest', undefined, investShape),

    makeRedeemInvitation: () =>
      zcf.makeInvitation(async (seat) => {
        try {
          const { give } = seat.getProposal();
          const q = give.Shares.value;
          if (q <= 0n) throw Error('give Shares > 0');
          if (q > supply) throw Error('redeem exceeds supply');
          const proceeds = navProceeds(q, reserveValue(), supply); // floor ⇒ proceeds ≤ Reserve, always (solvency)
          const { zcfSeat: burn } = zcf.makeEmptySeatKit();
          atomicRearrange(zcf, harden([
            [seat, burn, { Shares: shares(q) }],
            [reserve, seat, { Reserve: ist(proceeds) }, { Proceeds: ist(proceeds) }],
          ]));
          sharesMint.burnLosses(harden({ Shares: shares(q) }), burn);
          burn.exit();
          seat.exit();
          supply -= q;
          return harden({ ok: true, redeemed: q, proceeds, supply, reserve: reserveValue() });
        } catch (err) { return fail(seat, err); }
      }, 'redeem', undefined, redeemShape),

    makeRouteIncomeInvitation: () =>
      zcf.makeInvitation(async (seat) => {
        try {
          const { give } = seat.getProposal();
          const amt = give.Income.value;
          if (amt <= 0n) throw Error('give Income > 0');
          atomicRearrange(zcf, harden([[seat, reserve, { Income: ist(amt) }, { Reserve: ist(amt) }]]));
          seat.exit();
          return harden({ ok: true, routed: amt, reserve: reserveValue() });
        } catch (err) { return fail(seat, err); }
      }, 'routeIncome', undefined, incomeShape),
  });

  return harden({ publicFacet });
};
harden(start);
