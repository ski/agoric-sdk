// @ts-check
/**
 * amm-pool — the Zoe contract for ADR 0106: a PERMISSIONLESS, multi-pool constant-product AMM. A singleton
 * factory (the feed-market / edition-market deploy shape: ONE Zoe instance manages N independent pools as
 * internal state), delegating ALL curve/reserve math to the pure `makeAmmFactory` core (proven in
 * amm-pool.test.mjs) and wiring the real ERTP assets + a real LP mint the core can't touch:
 *
 *   - anyone may open a pool for ANY two issuers, no protocol gate (`openPool`) — moimoi's contract does not
 *     choose which pairings exist (ADR 0106 §3.1);
 *   - each pool's two assets live in their OWN per-pool reserve seats (real escrow, not a mirrored bigint the
 *     way feed-market's IST-only reserve works — here BOTH sides are arbitrary, dynamically-registered issuers);
 *   - LP shares are a REAL, per-pool Zoe mint (`zcf.makeZCFMint`) — portable, transferable independently of
 *     this contract, unlike feed-market's ledger-based positions (ADR 0106's corrected §3.1; see the
 *     amm-pool-core.js fix commit for why a ledger was rejected here).
 *
 * Because Zoe's keyword→brand mapping is per-CONTRACT-INSTANCE, not per-pool, each pool gets its own numbered
 * keyword triple (A<n>/B<n>/LP<n>) internally — the caller-facing `poolId` is an arbitrary human string used
 * only for lookup/display in the pure core, never a Zoe keyword itself.
 *
 * STATUS: proven against a real Zoe instance (amm-pool.test.mjs, 12/12, real ERTP issuers/escrow/LP mint) and
 * deployed live on the WSL chain (ADR 0106). Relay wiring (scripts/chain-relay.mjs) is what this `publish`
 * merge exists for — per this repo's own documented lesson (an offer result cannot carry a record back to a
 * caller, only a contract's OWN vstorage projection can), the Zoe-side keywords (kwA/kwB/kwLP) and the LP
 * brand's BOARD ID are published into vstorage here so the relay can read them after `openPool`, rather than
 * trying to recover them from an offer result.
 *
 * privateArgs: { storageNode, board? }  (no verifier — nothing here needs a signature; escrowing IS the
 * authority. `board` is optional — without it, the LP brand still works for on-chain composition, but the
 * relay has no board-id string to build an off-chain withdraw offer's slots with.)
 */
import { Far, E } from '@endo/far';
import { AmountMath, AssetKind } from '@agoric/ertp';
import { atomicRearrange } from '../../contractSupport/index.js';
import { M } from '@agoric/store';
import { makeAmmFactory } from './amm-pool-core.js';

export const start = async (zcf, privateArgs) => {
  const { storageNode, board } = privateArgs ?? {};

  // per-pool bookkeeping the pure core doesn't (and shouldn't) know about: the Zoe-side keyword names, the two
  // reserve seats holding real escrow, and the LP mint. Keyed by the SAME poolId the pure core uses.
  const zoeState = new Map(); // poolId -> { kwA, kwB, kwLP, lpMint, lpBrand, lpBrandBoardId, brandA, brandB, reserveSeatA, reserveSeatB }
  let poolCount = 0;

  const safe = (id) => String(id).replace(/[^a-zA-Z0-9_-]/g, '_');
  const poolsNodeP = storageNode ? E(storageNode).makeChildNode('pools') : null;
  // merge the Zoe-side keyword/brand metadata the pure core doesn't know about into every published view — the
  // relay reads THIS, never an offer result, to learn which keywords a pool's deposit/withdraw/swap offers need.
  const publish = async (id, view) => {
    if (!poolsNodeP) return;
    const zs = zoeState.get(id);
    const merged = zs ? { ...view, kwA: zs.kwA, kwB: zs.kwB, kwLP: zs.kwLP, lpBrandBoardId: zs.lpBrandBoardId ?? null, lpIssuerBoardId: zs.lpIssuerBoardId ?? null, brandABoardId: zs.brandABoardId ?? null, brandBBoardId: zs.brandBBoardId ?? null } : view;
    try { const c = await E(await poolsNodeP).makeChildNode(safe(id)); await E(c).setValue(JSON.stringify(merged)); } catch { /* best-effort */ }
  };

  const core = makeAmmFactory({ publish });

  const fail = (seat, err) => { if (!seat.hasExited()) seat.exit(err); return harden({ ok: false, reason: String((err && err.message) || err) }); };

  return harden({
    publicFacet: Far('ammPool', {
      exists: (id) => core.exists(id),
      getState: (id) => core.getState(id),
      quoteSwap: (id, sideIn, amountIn) => core.quoteSwap(id, sideIn, amountIn),
      /** The Zoe keywords a caller MUST use to build a valid deposit/withdraw/swap proposal for this pool —
       *  auto-generated per pool at open time (Zoe's keyword→brand map is contract-instance-global), so a
       *  caller cannot guess them and must ask. Also returned directly by `openPool`. */
      getKeywords: (poolId) => {
        const zs = zoeState.get(poolId);
        if (!zs) throw Error(`pool ${poolId} does not exist`);
        return harden({ kwA: zs.kwA, kwB: zs.kwB, kwLP: zs.kwLP, lpBrand: zs.lpBrand });
      },

      /** OPEN a pool for ANY two issuers — permissionless, no gate, no protocol approval (ADR 0106 §3.1). An
       *  INVITATION with an EMPTY proposal (nothing escrowed, nothing minted) — not a plain method — because
       *  this stack's only off-chain-to-contract write path is a Zoe offer via the smart wallet's
       *  `executeOffer` (even feed-market's zero-money wrap/unwrap goes through `makeFeedOpInvitation` the
       *  same way; a plain async method has no such path). `issuerA`/`issuerB` arrive as `offerArgs` — the
       *  relay resolves them to real issuer Remotables via board slots before building the offer. Refused if
       *  `poolId` is already taken. Registers both issuers with Zoe under fresh, pool-scoped keywords (Zoe's
       *  keyword→brand map is contract-instance-global, so every pool needs its own keyword pair) and creates
       *  this pool's own LP mint + two reserve seats. */
      makeOpenPoolInvitation: () => zcf.makeInvitation(async (seat, offerArgs) => {
        try {
          seat.exit(); // nothing escrowed — this offer only carries offerArgs, same shape as makeFeedOpInvitation
          const { poolId, issuerA, issuerB, feeBp } = offerArgs || {};
          if (!poolId || !issuerA || !issuerB) throw Error('offerArgs { poolId, issuerA, issuerB } required');
          if (zoeState.has(poolId)) throw Error(`pool ${poolId} already exists`);
          poolCount += 1;
          const n = poolCount;
          const kwA = `A${n}`; const kwB = `B${n}`; const kwLP = `LP${n}`;
          await zcf.saveIssuer(issuerA, kwA);
          await zcf.saveIssuer(issuerB, kwB);
          const brandA = zcf.getBrandForIssuer(issuerA);
          const brandB = zcf.getBrandForIssuer(issuerB);
          const lpMint = await zcf.makeZCFMint(kwLP, AssetKind.NAT);
          const { brand: lpBrand, issuer: lpIssuer } = lpMint.getIssuerRecord();
          const { zcfSeat: reserveSeatA } = zcf.makeEmptySeatKit();
          const { zcfSeat: reserveSeatB } = zcf.makeEmptySeatKit();
          // register the LP brand AND both pool asset brands with the board (if one was supplied) so each gets
          // a real board ID — an off-chain caller (the relay) can only reference a Remotable in an offer's
          // `slots` via a board ID string. Registering brandA/brandB here (not just relying on the relay
          // already knowing them from a well-known name like IST) is what keeps this general for a pool
          // between two genuinely arbitrary, non-agoricNames-registered issuers (ADR 0106 §3.1's whole point).
          const lpBrandBoardId = board ? await E(board).getId(lpBrand) : null;
          // the LP ISSUER's board id too (issue #239/#245) — suggestIssuer (ADR 0107) needs an issuer, not a
          // brand, to create a purse. Without this a withdrawer has no way to introduce the LP asset to their
          // smart wallet before giving it in a withdraw offer.
          const lpIssuerBoardId = board ? await E(board).getId(lpIssuer) : null;
          const brandABoardId = board ? await E(board).getId(brandA) : null;
          const brandBBoardId = board ? await E(board).getId(brandB) : null;
          zoeState.set(poolId, { kwA, kwB, kwLP, lpMint, lpBrand, lpIssuer, lpBrandBoardId, lpIssuerBoardId, brandA, brandB, brandABoardId, brandBBoardId, reserveSeatA, reserveSeatB });
          const r = core.openPool({ poolId, brandA: String(brandA), brandB: String(brandB), feeBp });
          return harden({ ...r, kwA, kwB, kwLP, lpBrand, lpBrandBoardId, lpIssuerBoardId, brandABoardId, brandBBoardId });
        } catch (err) { return harden({ ok: false, reason: String((err && err.message) || err) }); }
      }, 'open pool'),

      /** DEPOSIT — give BOTH pool assets under this pool's own keywords (ADR 0106 §3.1: escrowing is the
       *  authority, no signature). Mints real LP tokens per the pure core's quote and pays them to the
       *  depositor on exit; the MINIMUM_LIQUIDITY floor from a pool's first deposit is minted to the
       *  CONTRACT's own seat and never allocated to any depositor — genuinely locked forever, not merely
       *  unclaimed. */
      makeDepositInvitation: (poolId) => {
        const zs = zoeState.get(poolId);
        if (!zs) throw Error(`pool ${poolId} does not exist`);
        const { kwA, kwB, kwLP, lpMint, lpBrand, reserveSeatA, reserveSeatB } = zs;
        const shape = M.splitRecord({ give: { [kwA]: M.any(), [kwB]: M.any() } });
        return zcf.makeInvitation(async (seat) => {
          try {
            const { [kwA]: giveA, [kwB]: giveB } = seat.getProposal().give;
            const r = core.deposit({ poolId, amountA: giveA.value, amountB: giveB.value });
            atomicRearrange(zcf, harden([
              [seat, reserveSeatA, { [kwA]: giveA }, { [kwA]: giveA }],
              [seat, reserveSeatB, { [kwB]: giveB }, { [kwB]: giveB }],
            ]));
            const minted = BigInt(r.minted);
            const locked = BigInt(r.lockedForever);
            if (locked > 0n) {
              // the permanent floor: minted, but allocated to an empty seat that immediately exits — nobody
              // ever holds it, so it can never be withdrawn by anyone, including the contract itself.
              const { zcfSeat: voidSeat } = zcf.makeEmptySeatKit();
              lpMint.mintGains({ [kwLP]: AmountMath.make(lpBrand, locked) }, voidSeat);
              voidSeat.exit();
            }
            lpMint.mintGains({ [kwLP]: AmountMath.make(lpBrand, minted) }, seat);
            seat.exit();
            return harden({ ok: true, poolId, minted: r.minted, reserveA: r.reserveA, reserveB: r.reserveB, supplyLP: r.supplyLP });
          } catch (err) { return fail(seat, err); }
        }, 'deposit liquidity', undefined, shape);
      },

      /** WITHDRAW — give real LP tokens under this pool's LP keyword; burning them (via Zoe's own mint,
       *  which refuses to burn more than the seat actually escrowed) IS the authority. Pays a pro-rata slice
       *  of both reserves. */
      makeWithdrawInvitation: (poolId) => {
        const zs = zoeState.get(poolId);
        if (!zs) throw Error(`pool ${poolId} does not exist`);
        const { kwA, kwB, kwLP, lpMint, reserveSeatA, reserveSeatB } = zs;
        const shape = M.splitRecord({ give: { [kwLP]: M.any() } });
        return zcf.makeInvitation(async (seat) => {
          try {
            const { [kwLP]: giveLP } = seat.getProposal().give;
            const r = core.withdraw({ poolId, lpBurn: giveLP.value });
            lpMint.burnLosses({ [kwLP]: giveLP }, seat);
            const amountA = AmountMath.make(zs.brandA, BigInt(r.amountA));
            const amountB = AmountMath.make(zs.brandB, BigInt(r.amountB));
            atomicRearrange(zcf, harden([
              [reserveSeatA, seat, { [kwA]: amountA }, { [kwA]: amountA }],
              [reserveSeatB, seat, { [kwB]: amountB }, { [kwB]: amountB }],
            ]));
            seat.exit();
            return harden({ ok: true, poolId, burned: r.burned, amountA: r.amountA, amountB: r.amountB, reserveA: r.reserveA, reserveB: r.reserveB });
          } catch (err) { return fail(seat, err); }
        }, 'withdraw liquidity', undefined, shape);
      },

      /** SWAP — give EITHER pool asset (whichever keyword is actually present in the offer decides direction);
       *  giving it is the authority. Returns the other asset per the constant-product quote, net of the pool's
       *  own fee. Refuses if the offer names neither of this pool's two keywords. */
      makeSwapInvitation: (poolId) => {
        const zs = zoeState.get(poolId);
        if (!zs) throw Error(`pool ${poolId} does not exist`);
        const { kwA, kwB, reserveSeatA, reserveSeatB } = zs;
        return zcf.makeInvitation(async (seat) => {
          try {
            const give = seat.getProposal().give;
            const sideIn = kwA in give ? 'A' : kwB in give ? 'B' : null;
            if (!sideIn) throw Error(`offer must give ${kwA} or ${kwB}`);
            const kwIn = sideIn === 'A' ? kwA : kwB;
            const kwOut = sideIn === 'A' ? kwB : kwA;
            const reserveSeatIn = sideIn === 'A' ? reserveSeatA : reserveSeatB;
            const reserveSeatOut = sideIn === 'A' ? reserveSeatB : reserveSeatA;
            const brandOut = sideIn === 'A' ? zs.brandB : zs.brandA;
            const amountIn = give[kwIn];
            const r = core.swap({ poolId, sideIn, amountIn: amountIn.value });
            const amountOut = AmountMath.make(brandOut, BigInt(r.amountOut));
            atomicRearrange(zcf, harden([
              [seat, reserveSeatIn, { [kwIn]: amountIn }, { [kwIn]: amountIn }],
              [reserveSeatOut, seat, { [kwOut]: amountOut }, { [kwOut]: amountOut }],
            ]));
            seat.exit();
            return harden({ ok: true, poolId, sideIn, amountIn: r.amountIn, amountOut: r.amountOut, reserveA: r.reserveA, reserveB: r.reserveB });
          } catch (err) { return fail(seat, err); }
        }, 'swap');
      },
    }),
  });
};
harden(start);
