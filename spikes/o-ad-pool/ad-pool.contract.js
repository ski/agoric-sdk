// @ts-check
import { AmountMath } from '@agoric/ertp';
import { E, Far } from '@endo/far';
import { M } from '@endo/patterns';

/**
 * ADR 0151 (#543, hardened #547) — Zoe Ad Pool Escrow Contract & Batched Settlement.
 *
 * Security invariants:
 * - `makeFundCampaignInvitation`: locks advertiser IST into `poolSeat`; prevents hijacking an existing `campaignId`
 *   or shortening its `campaignEndMs` / `settleGraceMs`.
 * - `makeRefundCampaignInvitation`: reads real `chainTimerService` time (no caller `nowMs`), enforces
 *   `nowMs >= campaignEndMs + settleGraceMs`, and delivers refund strictly to `c.advertiserAddr`'s `depositFacet`.
 * - `creatorFacet.settleBatch`: gated to governance/settler authority (never unauthenticated on `publicFacet`),
 *   enforcing `batchId` idempotency and `remainingUist >= totalAmount`.
 */
export const start = async (zcf, privateArgs) => {
  const { Asset: assetBrand } = zcf.getTerms().brands;
  const storageNode = privateArgs?.storageNode;
  const timerService = privateArgs?.timerService;
  const namesByAddress = privateArgs?.namesByAddress;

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
        const { campaignId, advertiserAddr, campaignEndMs, settleGraceMs } = offerArgs || {};
        if (!campaignId || !advertiserAddr || !campaignEndMs) {
          seat.fail(new Error('campaignId, advertiserAddr, campaignEndMs required'));
          return 'invalid-args';
        }
        const giveAmt = seat.getAmountAllocated('Asset', assetBrand);
        if (AmountMath.isEmpty(giveAmt)) {
          seat.fail(new Error('campaign deposit must be positive'));
          return 'empty';
        }
        const key = String(campaignId);
        const prev = campaigns.get(key);
        if (prev && prev.advertiserAddr !== String(advertiserAddr)) {
          seat.fail(new Error('campaignId belongs to another advertiser'));
          return 'unauthorized';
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
        const { campaignId } = offerArgs || {};
        const key = String(campaignId || '');
        const c = campaigns.get(key);
        if (!c) {
          seat.fail(new Error(`unknown campaign: ${key}`));
          return 'not-found';
        }
        if (!timerService || !namesByAddress) {
          seat.fail(new Error('timerService and namesByAddress required for safe refund'));
          return 'misconfigured';
        }
        const ts = await E(timerService).getCurrentTimestamp();
        const nowMs = Number(ts.absValue) * 1000;
        if (nowMs < c.campaignEndMs + c.settleGraceMs) {
          seat.fail(new Error('refund time-locked until campaignEndMs + settleGraceMs'));
          return 'time-locked';
        }
        const rem = BigInt(c.remainingUist);
        if (rem <= 0n || c.refunded) {
          seat.fail(new Error('no remaining escrow to refund'));
          return 'empty';
        }
        const payout = AmountMath.make(assetBrand, rem);
        const { zcfSeat: payoutSeat, userSeat } = zcf.makeEmptySeatKit();
        zcf.atomicRearrange(harden([[poolSeat, payoutSeat, { Asset: payout }]]));
        payoutSeat.exit();
        const pmt = await E(userSeat).getPayout('Asset');
        const depositFacet = await E(namesByAddress).lookup(c.advertiserAddr, 'depositFacet');
        await E(depositFacet).receive(pmt);
        c.remainingUist = '0';
        c.refunded = true;
        seat.exit();
        publish();
        return `refunded:${key}:${rem}`;
      },
      'refundAdCampaign',
    );

  const publicFacet = Far('AdPoolPublicFacet', {
    makeFundCampaignInvitation,
    makeRefundCampaignInvitation,
    getTotalEscrowed: () => String(poolSeat.getAmountAllocated('Asset', assetBrand).value),
  });

  const creatorFacet = Far('AdPoolCreatorFacet', {
    makeSettleBatchInvitation: () =>
      zcf.makeInvitation(
        (seat, offerArgs) => {
          const { batchId, campaignId, totalAmount } = offerArgs || {};
          if (!batchId || !campaignId || !totalAmount) {
            seat.fail(new Error('batchId, campaignId, totalAmount required'));
            return 'invalid-args';
          }
          const bKey = String(batchId);
          if (settledBatches.has(bKey)) {
            seat.fail(new Error(`batch already settled: ${bKey}`));
            return 'replay';
          }
          const c = campaigns.get(String(campaignId));
          if (!c) {
            seat.fail(new Error(`unknown campaign: ${campaignId}`));
            return 'not-found';
          }
          const reqVal = BigInt(totalAmount);
          const rem = BigInt(c.remainingUist);
          if (reqVal <= 0n || reqVal > rem) {
            seat.fail(new Error('insufficient campaign escrow'));
            return 'insufficient-escrow';
          }
          const payout = AmountMath.make(assetBrand, reqVal);
          zcf.atomicRearrange(harden([[poolSeat, seat, { Asset: payout }]]));
          c.remainingUist = String(rem - reqVal);
          settledBatches.add(bKey);
          seat.exit();
          publish();
          return `settled:${bKey}:${reqVal}`;
        },
        'settleAdBatch',
      ),
  });

  publish();
  return harden({ publicFacet, creatorFacet });
};
harden(start);
