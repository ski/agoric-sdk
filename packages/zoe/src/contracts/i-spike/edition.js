// @ts-check
/**
 * edition — ADR 0031: a post mints as an EDITION on a bonding curve. Same curve+reserve+NAV module as the
 * creator share (ADR 0032, income-share.js) — it imports the identical curve-math.js — but the minted asset is
 * a SET of NUMBERED copies {postId, n} (the collectible/provenance), not a fungible share. Minting the Nth copy
 * walks the curve; the buyback redeems a copy at pro-rata NAV (NOT the nominal curve — ADR 0031 §3 solvency).
 *
 *   mint     (give Capital: IST, want Edition; offerArgs { count }): cost = Σ effectivePrice(supply..+count);
 *            split → toReserve / toCreator / toLineage; mint copies #supply..#supply+count-1 to the buyer.
 *   buyback  (give Edition, want Proceeds: IST): proceeds = copies · (Reserve/supply); burn the copies.
 *   routeIncome (give Income: IST): deposit into the Reserve (e.g. the toCreator cut routed to a 0032 reserve).
 *
 * customTerms: { postId, p0, k, reserveBp, lineage: [{ address, bp }], creatorAddress }
 * privateArgs: { namesByAddress }
 */
import { Far, E } from '@endo/far';
import { AmountMath, AssetKind } from '@agoric/ertp';
import { atomicRearrange, withdrawFromSeat } from '../../contractSupport/index.js';
import { M } from '@agoric/store';
import { costOf, splitOf, navProceeds } from './curve-math.js';

export const start = async (zcf, privateArgs) => {
  const terms = zcf.getTerms();
  const { Capital: istBrand } = terms.brands;
  const { postId, p0, k, reserveBp, lineage = [], creatorAddress } = terms;
  const { namesByAddress } = privateArgs;
  const depositFacetFor = (address) => E(namesByAddress).lookup(address, 'depositFacet');

  const P0 = BigInt(p0), K = BigInt(k), RBP = BigInt(reserveBp);
  const params = { P0, K, RBP };
  const lineageBps = lineage.map((l) => BigInt(l.bp));
  const ist = (v) => AmountMath.make(istBrand, v);

  const editionMint = await zcf.makeZCFMint('Edition', AssetKind.SET);
  const { brand: editionBrand } = editionMint.getIssuerRecord();
  // a SET amount of `count` numbered copies starting at serial `from`.
  const copies = (from, count) => {
    const elems = [];
    for (let i = 0; i < Number(count); i += 1) elems.push({ postId, n: Number(from) + i });
    return AmountMath.make(editionBrand, harden(elems));
  };

  const { zcfSeat: reserve } = zcf.makeEmptySeatKit(); // the glass-walled IST reserve (keyword Reserve)
  const reserveValue = () => { const a = reserve.getCurrentAllocation().Reserve; return a ? a.value : 0n; };
  let supply = 0n;

  const fail = (seat, err) => { if (!seat.hasExited()) seat.exit(err); return harden({ ok: false, reason: String((err && err.message) || err) }); };
  const mintShape = M.splitRecord({ give: { Capital: M.any() } });
  const buybackShape = M.splitRecord({ give: { Edition: M.any() } });
  const incomeShape = M.splitRecord({ give: { Income: M.any() } });

  const publicFacet = Far('edition', {
    getState: () => harden({ postId, supply, reserve: reserveValue(), p0: P0, k: K, reserveBp: RBP }),
    quote: (count) => costOf(reserveValue(), supply, BigInt(count), params),
    navMicro: () => (supply > 0n ? (reserveValue() * 1000000n) / supply : 0n),

    makeMintInvitation: () =>
      zcf.makeInvitation(async (seat, offerArgs) => {
        try {
          const count = BigInt((offerArgs && offerArgs.count) || 0);
          if (count <= 0n) throw Error('offerArgs.count > 0 required');
          const cost = costOf(reserveValue(), supply, count, params);
          const { toReserve, toLineage, toCreator } = splitOf(cost, RBP, lineageBps);
          const minted = copies(supply, count); // copies #supply..#supply+count-1
          const { zcfSeat: tmp } = zcf.makeEmptySeatKit();
          const { zcfSeat: payout } = zcf.makeEmptySeatKit();
          editionMint.mintGains(harden({ Edition: minted }), tmp);
          atomicRearrange(zcf, harden([
            [seat, reserve, { Capital: ist(toReserve) }, { Reserve: ist(toReserve) }],
            [seat, payout, { Capital: ist(cost - toReserve) }],
            [tmp, seat, { Edition: minted }],
          ]));
          seat.exit();
          tmp.exit();
          supply += count;
          const dests = [{ address: creatorAddress, value: toCreator }, ...lineage.map((l, i) => ({ address: l.address, value: toLineage[i] }))].filter((d) => d.value > 0n);
          const pays = [];
          for (const d of dests) pays.push(await withdrawFromSeat(zcf, payout, harden({ Capital: ist(d.value) })));
          payout.exit();
          await Promise.all(dests.map((d, i) => E(depositFacetFor(d.address)).receive(pays[i].Capital)));
          return harden({ ok: true, minted: minted.value, invested: cost, supply, reserve: reserveValue() });
        } catch (err) { return fail(seat, err); }
      }, 'mint edition', undefined, mintShape),

    makeBuybackInvitation: () =>
      zcf.makeInvitation(async (seat) => {
        try {
          const { give } = seat.getProposal();
          const back = give.Edition;
          const count = BigInt(back.value.length);
          if (count <= 0n) throw Error('give Edition (≥1 copy)');
          const proceeds = navProceeds(count, reserveValue(), supply); // pro-rata NAV, NOT the nominal curve
          const { zcfSeat: burn } = zcf.makeEmptySeatKit();
          atomicRearrange(zcf, harden([
            [seat, burn, { Edition: back }],
            [reserve, seat, { Reserve: ist(proceeds) }, { Proceeds: ist(proceeds) }],
          ]));
          editionMint.burnLosses(harden({ Edition: back }), burn);
          burn.exit();
          seat.exit();
          supply -= count;
          return harden({ ok: true, boughtBack: count, proceeds, supply, reserve: reserveValue() });
        } catch (err) { return fail(seat, err); }
      }, 'buy back edition', undefined, buybackShape),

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
