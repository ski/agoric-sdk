// @ts-check
import { AmountMath } from '@agoric/ertp';
import { E, Far } from '@endo/far';
import { M } from '@endo/patterns';
import { canon, verifySig } from './cap-verify.js';

const te = new TextEncoder();

/**
 * ADR 0151 (#543, hardened #547, re-hardened #601) — Zoe Ad Pool Escrow Contract & Batched Settlement.
 *
 * Security invariants:
 * - `makeFundCampaignInvitation`: locks advertiser IST into `poolSeat`; prevents hijacking an existing `campaignId`
 *   or shortening its `campaignEndMs` / `settleGraceMs`.
 * - `makeRefundCampaignInvitation`: reads real `chainTimerService` time (no caller `nowMs`), enforces
 *   `nowMs >= campaignEndMs + settleGraceMs`, and delivers refund strictly to `c.advertiserAddr`'s `depositFacet`.
 * - `settleBatch`: a PUBLIC invitation gated by an Ed25519 signature from a deploy-fixed `settlerPub` — see
 *   the #601 note below for why, and why it pays named `recipients` rather than the caller's own seat.
 *
 * ⚠ #601 — TWO BUGS FIXED HERE, FOUND DEPLOYING THE SIBLING attention-pool CONTRACT (#599):
 *
 *  1. `settleBatch` lived on `creatorFacet`. A core-eval resolves that kit into the bootstrap promise space,
 *     where NOTHING ONLINE HOLDS IT — so it could never actually be invoked; a campaign would fund correctly
 *     and payouts would be impossible. (Confirmed: this contract was never deployed — #543.)
 *
 *  2. Separately, and worse: the ORIGINAL settle paid the batch total straight into the SETTLER'S OWN SEAT
 *     (`atomicRearrange(poolSeat, seat, …)`, then `seat.exit()`). Zoe hands a seat's allocation to whoever
 *     constructed that offer. So simply moving settle to `publicFacet` without fixing this would make it an
 *     unauthenticated drain: ANYONE submitting a valid-looking settle offer would receive the campaign's
 *     escrow into their own wallet, bypassing the creator/UBI/protocol split ADR 0151 §4 describes entirely.
 *
 *  Fixed exactly like attention-pool (itself following `generate-escrow.js`'s original reasoning — the
 *  protocol address is held off the relay, ADR 0105/#236, so nothing online can sign as it, and a MINTED
 *  invitation is consumed by one offer, making settle once-ever): settle is public, authority is a HELD KEY
 *  presented per-intent and verified in-vat, and it pays explicit `recipients` via `namesByAddress` —
 *  never the submitter. Whoever broadcasts merely sponsors gas and receives nothing.
 */

/** The exact bytes the platform signs to authorize ONE batch settlement. Scoped to the batch, the campaign,
 *  the total AND the full recipient split — so a captured signature cannot be replayed against a different
 *  campaign, inflated, or redirected to a different payee, and is dead once that `batchId` is settled. */
export const settleAdBatchMsg = (batchId, campaignId, totalAmount, recipients) =>
  te.encode(
    canon({
      batchId: String(batchId),
      campaignId: String(campaignId),
      op: 'settleAdBatch',
      recipients: recipients.map((r) => ({ address: String(r.address), value: String(r.value) })),
      totalAmount: String(totalAmount),
    }),
  );
export const start = async (zcf, privateArgs) => {
  const { Asset: assetBrand } = zcf.getTerms().brands;
  const storageNode = privateArgs?.storageNode;
  const timerService = privateArgs?.timerService;
  const namesByAddress = privateArgs?.namesByAddress;
  const settlerPub = privateArgs?.settlerPub;
  // Refuse to start a pool nothing can ever pay out — the v1 mistake #599 found and this fixes (#601).
  if (!settlerPub) throw Error('settlerPub required (the key allowed to authorize a batch settle)');
  if (!namesByAddress) throw Error('namesByAddress required (settle pays recipients through it)');

  const { zcfSeat: poolSeat } = zcf.makeEmptySeatKit();
  /** @type {Map<string, { campaignId: string; advertiserAddr: string; budgetUist: string; remainingUist: string; campaignEndMs: number; settleGraceMs: number; refunded: boolean }>} */
  const campaigns = new Map();
  /** @type {Set<string>} */
  const settledBatches = new Set();

  const publish = () => {
    if (!storageNode) return;
    const poolAmt = poolSeat.getAmountAllocated('Asset', assetBrand);
    const snapshot = {
      totalEscrowed: String(poolAmt.value),
      campaignCount: campaigns.size,
      settledBatchCount: settledBatches.size,
      campaigns: [...campaigns.values()],
    };
    void E(storageNode).setValue(JSON.stringify(snapshot)).catch(() => {});
  };

  const makeFundCampaignInvitation = () =>
    zcf.makeInvitation(
      (seat, offerArgs) => {
        // #601 — REFUSALS THROW. `seat.fail(reason)` exits the seat with a full refund (the money is safe
        // either way), but it does NOT reject this handler's own return — a caller that only checks whether
        // `getOfferResult()` resolved would read "campaignId belongs to another advertiser" as success. Every
        // refusal below now throws (Zoe still refunds a thrown offer); the rest of this contract already
        // follows this rule everywhere else.
        const { campaignId, advertiserAddr, campaignEndMs, settleGraceMs } = offerArgs || {};
        if (!campaignId || !advertiserAddr || !campaignEndMs) {
          throw Error('campaignId, advertiserAddr, campaignEndMs required');
        }
        const giveAmt = seat.getAmountAllocated('Asset', assetBrand);
        if (AmountMath.isEmpty(giveAmt)) {
          throw Error('campaign deposit must be positive');
        }
        const key = String(campaignId);
        const prev = campaigns.get(key);
        if (prev && prev.advertiserAddr !== String(advertiserAddr)) {
          throw Error('campaignId belongs to another advertiser');
        }
        zcf.atomicRearrange(harden([[seat, poolSeat, { Asset: giveAmt }]]));
        const nextTotal = (prev ? BigInt(prev.budgetUist) : 0n) + giveAmt.value;
        const nextRem = (prev ? BigInt(prev.remainingUist) : 0n) + giveAmt.value;
        const endMs = prev ? Math.max(prev.campaignEndMs, Number(campaignEndMs)) : Number(campaignEndMs);
        const graceMs = prev ? Math.max(prev.settleGraceMs, Number(settleGraceMs ?? 24 * 3600_000)) : Number(settleGraceMs ?? 24 * 3600_000);
        campaigns.set(key, {
          campaignId: key,
          advertiserAddr: String(advertiserAddr),
          budgetUist: String(nextTotal),
          remainingUist: String(nextRem),
          campaignEndMs: endMs,
          settleGraceMs: graceMs,
          refunded: false,
        });
        seat.exit();
        publish();
        return `funded:${key}:${giveAmt.value}`;
      },
      'fundAdCampaign',
      undefined,
      M.splitRecord({ give: { Asset: M.any() } }),
    );

  const makeRefundCampaignInvitation = () =>
    zcf.makeInvitation(
      async (seat, offerArgs) => {
        // #601 — REFUSALS THROW, same reasoning as the fund invitation above: this caller's own seat gives
        // and wants nothing, so `seat.fail()` here had nothing to refund anyway — it just meant a refusal
        // silently resolved as a success-shaped string.
        if (!seat.hasExited()) seat.exit(); // refund's TRIGGERING seat is a bystander; release it up front
        const { campaignId } = offerArgs || {};
        const key = String(campaignId || '');
        const c = campaigns.get(key);
        if (!c) throw Error(`unknown campaign: ${key}`);
        if (!timerService || !namesByAddress) throw Error('timerService and namesByAddress required for safe refund');
        const ts = await E(timerService).getCurrentTimestamp();
        const nowMs = Number(ts.absValue) * 1000;
        if (nowMs < c.campaignEndMs + c.settleGraceMs) throw Error('refund time-locked until campaignEndMs + settleGraceMs');
        const rem = BigInt(c.remainingUist);
        if (rem <= 0n || c.refunded) throw Error('no remaining escrow to refund');
        const payout = AmountMath.make(assetBrand, rem);
        const { zcfSeat: payoutSeat, userSeat } = zcf.makeEmptySeatKit();
        zcf.atomicRearrange(harden([[poolSeat, payoutSeat, { Asset: payout }]]));
        payoutSeat.exit();
        const pmt = await E(userSeat).getPayout('Asset');
        const depositFacet = await E(namesByAddress).lookup(c.advertiserAddr, 'depositFacet');
        await E(depositFacet).receive(pmt);
        c.remainingUist = '0';
        c.refunded = true;
        publish();
        return `refunded:${key}:${rem}`;
      },
      'refundAdCampaign',
    );

  /** SETTLE `totalAmount` out of `campaignId` to `recipients` ({address, value}[], summing to totalAmount),
   *  once per `batchId`. offerArgs: { batchId, campaignId, totalAmount, recipients, sig }.
   *
   *  Public + signature-gated (#601) — see the file header for why this must never pay the calling seat.
   *  The settler gives and wants nothing from Zoe (the payout goes to each recipient's own depositFacet);
   *  release their seat immediately so a throw below can never strand it. */
  const makeSettleBatchInvitation = () =>
    zcf.makeInvitation(async (settlerSeat, offerArgs) => {
      if (!settlerSeat.hasExited()) settlerSeat.exit();
      const { batchId, campaignId, totalAmount, recipients, sig } = offerArgs || {};
      if (!batchId || !campaignId || totalAmount === undefined || totalAmount === null) {
        throw Error('batchId, campaignId, totalAmount required');
      }
      if (!Array.isArray(recipients) || recipients.length === 0) throw Error('recipients required');
      const bKey = String(batchId);
      if (settledBatches.has(bKey)) throw Error(`batch already settled: ${bKey}`);
      // Verify BEFORE any state change, so a refused settle leaves the campaign exactly as it was.
      if (!verifySig(settlerPub, settleAdBatchMsg(bKey, campaignId, totalAmount, recipients), sig)) {
        throw Error('settle not authorized (bad or missing signature)');
      }
      const c = campaigns.get(String(campaignId));
      if (!c) throw Error(`unknown campaign: ${campaignId}`);
      const total = BigInt(totalAmount);
      if (total <= 0n) throw Error('totalAmount must be positive');
      const sum = recipients.reduce((acc, r) => acc + BigInt(r.value), 0n);
      if (sum !== total) throw Error('recipients must sum to totalAmount');
      const rem = BigInt(c.remainingUist);
      if (total > rem) throw Error('insufficient campaign escrow');

      // Offer-safety: resolve every depositFacet BEFORE moving anything. An unresolvable recipient must
      // fail the WHOLE batch (still fully retryable — nothing was taken from the campaign yet) rather than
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
      // re-settleable (it already left the campaign), and must not let it replay either.
      c.remainingUist = String(rem - total);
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
      publish();
      return `settled:${bKey}:${total}`;
    }, 'settleAdBatch');

  const publicFacet = Far('AdPoolPublicFacet', {
    makeFundCampaignInvitation,
    makeRefundCampaignInvitation,
    makeSettleBatchInvitation,
    getTotalEscrowed: () => String(poolSeat.getAmountAllocated('Asset', assetBrand).value),
  });

  publish();
  return harden({ publicFacet });
};
harden(start);
