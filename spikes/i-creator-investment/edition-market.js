// @ts-check
/**
 * edition-market — the singleton FACTORY for ADR 0031 editioned works (the deploy shape, like creator-market.js /
 * lendingRegistry: ONE Zoe instance manages N per-post editions as internal state). Unlike the creator SHARE
 * (a registry ledger keyed by pubkey, ADR 0032 §F privacy), an edition copy is a REAL ERTP SET asset — a numbered,
 * provenance-bearing collectible the buyer custodies in their own wallet. That's deliberate: editions are
 * public-by-the-creator's-opt-in (ADR 0031 §non-goals), so ERTP linkability is acceptable here; shares are not.
 *
 * One Edition SET mint serves the whole factory; each copy is `{ postId, n }`, so #7 of post A and #7 of post B
 * never collide. The curve+reserve+NAV math is the SAME module the share uses (curve-math.js) — an edition is
 * structurally a per-post share whose unit is "a numbered copy of this work."
 *
 *   openEdition (signed `mintable` cap, ADR 0006 membrane — verified in-vat like the investable cap)
 *   mint     (give Capital: IST; offerArgs { postId, count }): cost = Σ effectivePrice; split → reserve/creator/
 *            lineage; mint copies #supply..#supply+count-1 to the buyer (offer-safe).
 *   buyback  (give Edition, want Proceeds: IST): proceeds = copies · (reserve/supply) — pro-rata NAV, NOT the
 *            nominal curve (ADR 0031 §3 solvency); burn the copies.
 *   routeIncome (give Income: IST; offerArgs { postId }): deposit into that post's reserve (the income pipe).
 *
 * Issuers:     { Capital: <IST issuer> }   (the Edition issuer is created here + exposed on the public facet)
 * privateArgs: { namesByAddress, storageNode? }   — resolve <address> → depositFacet; vstorage projection root.
 */
import { Far, E } from '@endo/far';
import { AmountMath, AssetKind } from '@agoric/ertp';
import { atomicRearrange, withdrawFromSeat } from '../../contractSupport/index.js';
import { M } from '@agoric/store';
import { costOf, splitOf, navProceeds } from './curve-math.js';
import { verifyMintableCap, verifySig, revokeMsg } from './cap-verify.js';

export const start = async (zcf, privateArgs) => {
  const { Capital: istBrand } = zcf.getTerms().brands;
  const { namesByAddress, storageNode, agoricNames } = privateArgs;
  const depositFacetFor = (a) => E(namesByAddress).lookup(a, 'depositFacet');
  const ist = (v) => AmountMath.make(istBrand, v);
  const zoe = zcf.getZoeService();

  // ADR 0031 §4 — AT-SOURCE auto-route: deposit the creator's mint cut straight into HER creatorMarket reserve
  // (raising NAV for everyone who backed her) instead of bank-sending it to her spending wallet. The editionMarket
  // makes a routeIncome offer to the creatorMarket on her behalf, withdrawing the cut from `payout`. THROWS if she
  // has no market / no investors (routeIncome needs supply) / agoricNames lacks creatorMarket — the caller then
  // falls back to a bank-send. Needs agoricNames (resolve creatorMarket) — absent on older deploys → no auto-route.
  const routeToCreatorReserve = async (creatorPub, payout, amount) => {
    if (!agoricNames) throw Error('agoricNames unavailable — cannot resolve creatorMarket');
    const cm = await E(zoe).getPublicFacet(await E(agoricNames).lookup('instance', 'creatorMarket'));
    const pmt = await withdrawFromSeat(zcf, payout, harden({ Capital: ist(amount) }));
    const seat = E(zoe).offer(await E(cm).makeRouteIncomeInvitation(), harden({ give: { Income: ist(amount) } }), harden({ Income: pmt.Capital }), harden({ market: creatorPub }));
    const r = await E(seat).getOfferResult(); // throws if the market is missing / has 0 supply
    if (!r || r.ok !== true) throw Error('routeIncome did not settle');
    return r;
  };

  // one Edition SET mint for the whole factory; copies tagged by postId so posts never collide.
  const editionMint = await zcf.makeZCFMint('Edition', AssetKind.SET);
  const { brand: editionBrand, issuer: editionIssuer } = editionMint.getIssuerRecord();
  const copies = (postId, from, count) => {
    const elems = [];
    for (let i = 0; i < Number(count); i += 1) elems.push({ postId, n: Number(from) + i });
    return AmountMath.make(editionBrand, harden(elems));
  };

  const posts = new Map(); // postId -> edition entry (internal state; never handed out)
  const get = (id) => { const p = posts.get(id); if (!p) throw Error(`no edition ${id}`); return p; };
  const reserveValue = (p) => { const a = p.reserve.getCurrentAllocation().Reserve; return a ? a.value : 0n; };
  const navMicro = (p) => (p.supply > 0n ? (reserveValue(p) * 1000000n) / p.supply : 0n);
  const params = (p) => ({ P0: p.P0, K: p.K, RBP: p.RBP });

  // the edition-open membrane (ADR 0031 §1) — the creator's signed `mintable` cap, verified in-vat (the same
  // seam verifyInvestableCap runs for the share market). Un-gated (demo) posts stay open.
  const checkOpen = (p, postId) => {
    // #155 — the cap may be signed by a DEVICE the creator authorized (ADR 0076). The device-auth chain is stored
    // with the cap and re-verified on every check, so revoking the link revokes the device's authority here too.
    if (p.mintableCap) { const v = verifyMintableCap(p.mintableCap, { creatorPub: p.creatorPub, postId, revoked: p.revoked, deviceAuth: p.deviceAuth }); if (!v.ok) throw Error(`edition not open: ${v.reason}`); return; }
  };

  // publish a post's PUBLIC edition state to vstorage (published.moimoiEdition.posts.<postId>) so the worker can
  // read supply/NAV/next-price without a contract call — exactly how the share market publishes. Best-effort.
  const safe = (id) => String(id).replace(/[^a-zA-Z0-9_-]/g, '_');
  const postsNodeP = storageNode ? E(storageNode).makeChildNode('posts') : null;
  const nextPrice = (p) => { try { return costOf(reserveValue(p), p.supply, 1n, params(p)); } catch { return 0n; } };
  const publish = async (postId, p) => {
    if (!postsNodeP) return;
    try { const c = await E(await postsNodeP).makeChildNode(safe(postId)); await E(c).setValue(JSON.stringify({ postId, supply: String(p.supply), reserve: String(reserveValue(p)), navMicro: String(navMicro(p)), nextPrice: String(nextPrice(p)), p0: String(p.P0), k: String(p.K), reserveBp: String(p.RBP), open: (() => { try { checkOpen(p, postId); return true; } catch { return false; } })() })); } catch { /* projection best-effort */ }
  };

  const fail = (seat, err) => { if (!seat.hasExited()) seat.exit(err); return harden({ ok: false, reason: String((err && err.message) || err) }); };
  const mintShape = M.splitRecord({ give: { Capital: M.any() } });
  const buybackShape = M.splitRecord({ give: { Edition: M.any() } });
  const incomeShape = M.splitRecord({ give: { Income: M.any() } });

  /** Open a per-post edition. The mintable cap must verify — you can't open an edition you haven't authorized. */
  const openEdition = (spec) => {
    const { postId } = spec;
    if (!postId) throw Error('postId required');
    if (posts.has(postId)) throw Error('edition exists');
    const { zcfSeat: reserve } = zcf.makeEmptySeatKit();
    const p = {
      reserve, supply: 0n, revoked: new Set(),
      P0: BigInt(spec.p0), K: BigInt(spec.k), RBP: BigInt(spec.reserveBp),
      lineage: spec.lineage || [], lineageBps: (spec.lineage || []).map((l) => BigInt(l.bp)),
      creatorAddress: spec.creatorAddress, creatorPub: spec.creatorPub, mintableCap: spec.mintableCap,
      deviceAuth: spec.deviceAuth, // #155 — present when a device signed the cap; absent when the account key did
      routeToMarket: spec.routeToMarket === true, // ADR 0031 §4 — auto-route the creator's cut into her reserve
    };
    checkOpen(p, postId); // refuse to open without a valid cap
    posts.set(postId, p);
    void publish(postId, p);
    return harden({ ok: true, postId });
  };

  /** CLOSE the edition (the creator signs { op:'revokeEdition', cap }). New mints refused; buyback stays open. */
  const doRevoke = (postId, { capId, sig, by }) => {
    const p = get(postId);
    const signer = by || p.creatorPub;
    const target = capId || (p.mintableCap && p.mintableCap.id);
    if (!target) throw Error('un-gated edition — nothing to revoke');
    if (signer !== p.creatorPub) throw Error('revoker is not the creator');
    if (!verifySig(signer, revokeMsg(target), sig)) throw Error('bad revoke signature');
    p.revoked.add(target); void publish(postId, p);
    return harden({ ok: true });
  };

  return harden({
    publicFacet: Far('editionMarket', {
      openEdition,
      editionIssuer: () => editionIssuer,
      editionBrand: () => editionBrand,
      getState: (id) => { const p = get(id); return harden({ postId: id, supply: p.supply, reserve: reserveValue(p), navMicro: navMicro(p), nextPrice: nextPrice(p), p0: p.P0, k: p.K, reserveBp: p.RBP }); },
      quote: (id, count) => { const p = get(id); return costOf(reserveValue(p), p.supply, BigInt(count), params(p)); },
      navMicro: (id) => navMicro(get(id)),
      isOpen: (id) => { try { checkOpen(get(id), id); return true; } catch { return false; } },

      // MINT — give Capital (offer-safe), mint `count` numbered copies of `postId` to the buyer. Paying IST is the
      // auth; the curve sets the price; the split funds reserve/creator/lineage (the income pipe into 0032).
      makeMintInvitation: () => zcf.makeInvitation(async (seat, offerArgs) => {
        try {
          const postId = offerArgs && offerArgs.postId;
          const p = get(postId); checkOpen(p, postId);
          const count = BigInt((offerArgs && offerArgs.count) || 0);
          if (count <= 0n) throw Error('offerArgs.count > 0 required');
          const cost = costOf(reserveValue(p), p.supply, count, params(p));
          const { toReserve, toLineage, toCreator } = splitOf(cost, p.RBP, p.lineageBps);
          const minted = copies(postId, p.supply, count); // copies #supply..#supply+count-1
          const { zcfSeat: tmp } = zcf.makeEmptySeatKit();
          const { zcfSeat: payout } = zcf.makeEmptySeatKit();
          editionMint.mintGains(harden({ Edition: minted }), tmp);
          atomicRearrange(zcf, harden([
            [seat, p.reserve, { Capital: ist(toReserve) }, { Reserve: ist(toReserve) }],
            [seat, payout, { Capital: ist(cost - toReserve) }],
            [tmp, seat, { Edition: minted }],
          ]));
          seat.exit();
          tmp.exit();
          p.supply += count;
          void publish(postId, p); // publish the funded state FIRST — the mint is done; payouts are follow-up
          // creator/lineage payouts are BEST-EFFORT (like the share market / royalty-market): an unprovisioned or
          // failed payee must NOT roll back the completed mint; its cut stays in the payout seat (recoverable).
          // The CREATOR cut auto-routes into her market reserve when she opted in + her market can take it (ADR
          // 0031 §4); otherwise (opt-out, no market, or 0 investors) it bank-sends to her wallet. Either way the
          // mint stands. The income feeds her backers exactly when there ARE backers — else it's her spending cash.
          if (toCreator > 0n) {
            let routed = false;
            if (p.routeToMarket) { try { await routeToCreatorReserve(p.creatorPub, payout, toCreator); routed = true; } catch { /* no market / 0 supply / unresolvable → fall back to a bank-send */ } }
            if (!routed) { try { const pay = await withdrawFromSeat(zcf, payout, harden({ Capital: ist(toCreator) })); await E(depositFacetFor(p.creatorAddress)).receive(pay.Capital); } catch { /* unprovisioned — stays in payout */ } }
          }
          const dests = p.lineage.map((l, i) => ({ address: l.address, value: toLineage[i] })).filter((d) => d.value > 0n);
          for (const d of dests) {
            try { const pay = await withdrawFromSeat(zcf, payout, harden({ Capital: ist(d.value) })); await E(depositFacetFor(d.address)).receive(pay.Capital); }
            catch { /* payee unprovisioned — cut stays in the payout seat; the mint stands */ }
          }
          if (!payout.hasExited()) payout.exit();
          return harden({ ok: true, minted: minted.value, invested: cost, supply: p.supply, reserve: reserveValue(p) });
        } catch (err) { return fail(seat, err); }
      }, 'mint edition', undefined, mintShape),

      // BUYBACK — give Edition, want Proceeds. Redeems at pro-rata NAV (reserve/supply), NEVER the nominal curve
      // (ADR 0031 §3 — solvent by construction). The postId rides in the copies; all must share one post.
      makeBuybackInvitation: () => zcf.makeInvitation(async (seat) => {
        try {
          const back = seat.getProposal().give.Edition;
          const count = BigInt(back.value.length);
          if (count <= 0n) throw Error('give Edition (≥1 copy)');
          const postId = back.value[0].postId;
          if (!back.value.every((e) => e.postId === postId)) throw Error('all copies must be the same post');
          const p = get(postId);
          const proceeds = navProceeds(count, reserveValue(p), p.supply); // pro-rata NAV, not the curve
          const { zcfSeat: burn } = zcf.makeEmptySeatKit();
          atomicRearrange(zcf, harden([
            [seat, burn, { Edition: back }],
            [p.reserve, seat, { Reserve: ist(proceeds) }, { Proceeds: ist(proceeds) }],
          ]));
          editionMint.burnLosses(harden({ Edition: back }), burn);
          burn.exit();
          seat.exit();
          p.supply -= count;
          void publish(postId, p);
          return harden({ ok: true, boughtBack: count, proceeds, supply: p.supply, reserve: reserveValue(p) });
        } catch (err) { return fail(seat, err); }
      }, 'buy back edition', undefined, buybackShape),

      // ROUTE INCOME — give Income, deposit one-way into a post's reserve (the income pipe; raises NAV for holders).
      makeRouteIncomeInvitation: () => zcf.makeInvitation(async (seat, offerArgs) => {
        try {
          const postId = offerArgs && offerArgs.postId;
          const p = get(postId);
          const amt = seat.getProposal().give.Income.value;
          if (amt <= 0n) throw Error('give Income > 0');
          atomicRearrange(zcf, harden([[seat, p.reserve, { Income: ist(amt) }, { Reserve: ist(amt) }]]));
          seat.exit();
          void publish(postId, p);
          return harden({ ok: true, routed: amt, reserve: reserveValue(p) });
        } catch (err) { return fail(seat, err); }
      }, 'routeIncome', undefined, incomeShape),

      // SIGNED NO-VALUE OPS (openEdition / revoke) — the relay drives these as an empty-proposal offer carrying
      // offerArgs.payload (the signed op JSON), exactly like the share market's makeMarketOpInvitation. The
      // authority is the cap/signature INSIDE the payload; any wallet may submit (sponsoring gas).
      makeEditionOpInvitation: () => zcf.makeInvitation(async (seat, offerArgs) => {
        try {
          seat.exit();
          const raw = (offerArgs && offerArgs.payload) || {};
          const op = typeof raw === 'string' ? JSON.parse(raw) : raw;
          if (op.op === 'openEdition') return openEdition(op.spec);
          if (op.op === 'revokeEdition') return doRevoke(op.postId, op);
          throw Error(`unknown edition op ${op.op}`);
        } catch (err) { if (!seat.hasExited()) seat.exit(err); return harden({ ok: false, reason: String((err && err.message) || err) }); }
      }, 'edition op'),

      revokeEdition: (id, args) => doRevoke(id, args),
    }),
  });
};
harden(start);
