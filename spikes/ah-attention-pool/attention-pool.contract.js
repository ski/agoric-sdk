// @ts-check
/**
 * attention-pool — the batched-settlement rail for tips, pay-per-view, and attention micropayments
 * (#593/#594, ADR 0170). Generalizes the Zoe Ad Pool Escrow (ADR 0151, #543) from "one advertiser funds
 * one campaign, claimed by the ad gateway" to "many payers fund one recipient's pool, claimed (net of a
 * protocol split) by that recipient."
 *
 * DEPOSIT is real, immediate, and structurally ungated — anyone can top up any `poolId`. The depositor's
 * own wallet sees the offer's own synchronous result as proof it landed; nobody has to poll a stranger's
 * balance the way `payment-rail.ts`'s `confirmGrantPayout` does for the existing per-offer rail. That is
 * the whole point: it is what makes tapping a tip button or unlocking a pay-per-view page fast.
 *
 * SETTLE is gated to `creatorFacet` — handed ONLY to whoever calls `start` (in production: the worker, at
 * `startInstance`, itself reachable only through the same `k`-of-`n` `PricingAction` governance gate every
 * other privileged settlement route already uses). There is no row anywhere that says "X may settle pool
 * Y" — the capability to settle a batch IS the object reference, never an ACL (the moimoi OCAP law).
 *
 * Offer-safety on settle mirrors `generate-escrow.js` and `ad-pool.contract.js`: every recipient's
 * `depositFacet` is resolved BEFORE any money moves, and the pool's remaining balance is decremented
 * before those moves run — so a throw partway through a batch can never leave it re-settleable, and a
 * recipient who cannot receive fails the WHOLE batch rather than stranding a partial payout.
 *
 * Issuers:     { Asset: <MOI/umoi issuer> }
 * privateArgs: { namesByAddress, storageNode? }
 */
import { AmountMath } from '@agoric/ertp';
import { E, Far } from '@endo/far';
import { M } from '@endo/patterns';
import { canon, verifySig } from './cap-verify.js';

const te = new TextEncoder();

/**
 * The exact bytes the platform signs to authorize ONE batch settlement. Scoped to the batch id, the pool, the
 * total, AND the full recipient split — so a captured signature cannot be replayed against a different pool,
 * a larger total, or a redirected payout, and is dead anyway once that `batchId` is in `settledBatches`.
 * `canon` is the same sorted-key serialization `signed-cap.ts` uses, so the worker's copy stays byte-identical.
 */
export const settleBatchMsg = (batchId, poolId, totalAmount, recipients) =>
  te.encode(
    canon({
      batchId: String(batchId),
      op: 'settleAttentionBatch',
      poolId: String(poolId),
      recipients: recipients.map((r) => ({ address: String(r.address), value: String(r.value) })),
      totalAmount: String(totalAmount),
    }),
  );

export const start = async (zcf, privateArgs) => {
  const { Asset: assetBrand } = zcf.getTerms().brands;
  const { namesByAddress, storageNode, settlerPub } = privateArgs || {};
  if (!namesByAddress) throw Error('namesByAddress required');
  // Refuse to start a pool nothing can ever pay out — the v1 mistake this contract was revised to fix (#599).
  if (!settlerPub) throw Error('settlerPub required (the key allowed to authorize a batch settle)');

  const { zcfSeat: poolSeat } = zcf.makeEmptySeatKit();
  /** @type {Map<string, bigint>} poolId -> remaining balance held for that pool */
  const pools = new Map();
  /** @type {Set<string>} settled batchIds — replay-proof */
  const settledBatches = new Set();

  const safe = (id) => String(id).replace(/[^a-zA-Z0-9_:-]/g, '_');
  const publish = async (poolId) => {
    if (!storageNode) return;
    const node = await E(storageNode).makeChildNode(safe(poolId));
    await E(node).setValue(JSON.stringify({ poolId, remainingUist: String(pools.get(poolId) ?? 0n) }));
  };

  /** Deposit into `poolId`. offerArgs: { poolId }. Ungated — anyone can fund anyone's pool. */
  const makeDepositInvitation = () =>
      zcf.makeInvitation(
        async (seat, offerArgs) => {
          try {
            const poolId = offerArgs && offerArgs.poolId;
            if (!poolId) throw Error('poolId required');
            const giveAmt = seat.getAmountAllocated('Asset', assetBrand);
            if (AmountMath.isEmpty(giveAmt)) throw Error('deposit must be positive');
            zcf.atomicRearrange(harden([[seat, poolSeat, { Asset: giveAmt }]]));
            pools.set(poolId, (pools.get(poolId) ?? 0n) + giveAmt.value);
            seat.exit();
            await publish(poolId);
            return `deposited:${poolId}:${giveAmt.value}`;
          } catch (err) {
            if (!seat.hasExited()) seat.exit(err);
            throw err;
          }
        },
        'depositAttention',
        undefined,
        M.splitRecord({ give: { Asset: M.any() } }),
      );

  /** SETTLE `totalAmount` out of `poolId` to `recipients` ({address, value}[], summing to totalAmount), once
   *  per `batchId`. offerArgs: { batchId, poolId, totalAmount, recipients, sig }.
   *
   *  ⚠ This is a PUBLIC invitation gated by `sig`, NOT a creatorFacet method — the #599 correction. A
   *  creatorFacet-only settle is unreachable: the core-eval resolves that kit into the bootstrap promise
   *  space and nothing online holds the reference, so deposits could accumulate and never be paid out
   *  (exactly how `o-ad-pool`'s equivalent ended up dead code). Same reasoning `generate-escrow.js` records:
   *  the protocol address is held OFF the relay (ADR 0105 / #236) so nothing online can sign as it, and a
   *  MINTED invitation is consumed by one offer, which would make settle a once-ever action.
   *
   *  Authority is therefore a HELD KEY presented per-intent and verified in-vat — never a stored role.
   *  Whoever broadcasts is irrelevant (the submitter only sponsors gas); only a `settlerPub` signature over
   *  THIS batch counts, and it cannot be redirected or replayed.
   *
   *  The settler gives and wants nothing from Zoe (the payout goes to each recipient's own depositFacet, not
   *  the settler's seat) — release their seat immediately so a throw below can never strand it. */
  const makeSettleBatchInvitation = () =>
      zcf.makeInvitation(async (settlerSeat, offerArgs) => {
        if (!settlerSeat.hasExited()) settlerSeat.exit();
        const { batchId, poolId, totalAmount, recipients, sig } = offerArgs || {};
        if (!batchId || !poolId || totalAmount === undefined || totalAmount === null) {
          throw Error('batchId, poolId, totalAmount required');
        }
        if (!Array.isArray(recipients) || recipients.length === 0) throw Error('recipients required');
        const bKey = String(batchId);
        if (settledBatches.has(bKey)) throw Error(`batch already settled: ${bKey}`);
        // Verify BEFORE any state change, so a refused settle leaves the pool exactly as it was.
        if (!verifySig(settlerPub, settleBatchMsg(bKey, poolId, totalAmount, recipients), sig)) {
          throw Error('settle not authorized (bad or missing signature)');
        }
        const total = BigInt(totalAmount);
        if (total <= 0n) throw Error('totalAmount must be positive');
        const sum = recipients.reduce((acc, r) => acc + BigInt(r.value), 0n);
        if (sum !== total) throw Error('recipients must sum to totalAmount');
        const rem = pools.get(poolId) ?? 0n;
        if (total > rem) throw Error('insufficient pool balance');

        // Offer-safety: resolve every depositFacet BEFORE moving anything. An unresolvable recipient must
        // fail the WHOLE batch (still fully retryable — nothing was taken from the pool yet) rather than
        // strand a partial payout the way distributing-after-exit would.
        const facets = [];
        for (const r of recipients) {
          try {
            facets.push(await E(namesByAddress).lookup(r.address, 'depositFacet'));
          } catch {
            throw Error(`recipient ${r.address} cannot receive (provision it first)`);
          }
        }

        // Mark settled BEFORE the moves: a throw partway through the payout loop must not leave this batch
        // re-settleable (it already left the pool), and must not let it replay either.
        pools.set(poolId, rem - total);
        settledBatches.add(bKey);
        for (let i = 0; i < recipients.length; i++) {
          const value = BigInt(recipients[i].value);
          if (value <= 0n) continue; // a zero-value leg is never deposited, so it needs no payout
          const amt = AmountMath.make(assetBrand, value);
          const { zcfSeat: payoutSeat, userSeat } = zcf.makeEmptySeatKit();
          zcf.atomicRearrange(harden([[poolSeat, payoutSeat, { Asset: amt }]]));
          payoutSeat.exit();
          const pmt = await E(userSeat).getPayout('Asset');
          await E(facets[i]).receive(pmt);
        }
        await publish(poolId);
        return `settled:${bKey}:${total}`;
      }, 'settleAttentionBatch');

  // One facet, both verbs. There is deliberately no creatorFacet: an object capability the bootstrap
  // promise space swallows is authority nobody can exercise (#599), and `settlerPub` already provides a
  // strictly better gate — presented per-intent, scoped to one batch, and re-issuable without a redeploy.
  const publicFacet = Far('AttentionPoolPublicFacet', {
    makeDepositInvitation,
    makeSettleBatchInvitation,
    /** Current remaining balance for `poolId`. A scalar, so it survives an offer result. */
    getPoolBalance: (poolId) => String(pools.get(poolId) ?? 0n),
  });

  return harden({ publicFacet });
};
harden(start);
