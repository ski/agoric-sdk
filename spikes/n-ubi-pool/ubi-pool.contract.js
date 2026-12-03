// @ts-check
import { AmountMath } from '@agoric/ertp';
import { E, Far } from '@endo/far';
import { M } from '@endo/patterns';

/**
 * ADR 0149 & ADR 0150 (hardened #547) — Zoe UBI Pool Contract (Protocol & Group UBI).
 *
 * Security invariants:
 * - Tracks `poolBalances` per `poolId` so a Group UBI epoch cannot drain Protocol UBI IST (and vice versa).
 * - `makeClaimInvitation` is gated to `creatorFacet` (authorized distributor) and delivers directly to `payoutAddr`
 *   via `namesByAddress` `depositFacet`, checking `[epochStartMs, epochEndMs]` against `chainTimerService`.
 */
export const start = async (zcf, privateArgs) => {
  const { Asset: assetBrand } = zcf.getTerms().brands;
  const storageNode = privateArgs?.storageNode;
  const timerService = privateArgs?.timerService;
  const namesByAddress = privateArgs?.namesByAddress;

  const { zcfSeat: poolSeat } = zcf.makeEmptySeatKit();
  /** @type {Map<string, bigint>} */
  const poolBalances = new Map();
  /** @type {Map<string, { poolId: string; epoch: number; amountPerMember: string; epochBudgetUist: string; remainingUist: string; epochStartMs: number; epochEndMs: number }>} */
  const epochs = new Map();
  /** @type {Set<string>} */
  const claimed = new Set();
  /** @type {Set<string>} */
  const slashed = new Set();

  const publish = () => {
    if (!storageNode) return;
    const poolAmt = poolSeat.getAmountAllocated('Asset', assetBrand);
    const snapshot = {
      poolBalance: String(poolAmt.value),
      poolBalances: Object.fromEntries([...poolBalances.entries()].map(([k, v]) => [k, String(v)])),
      epochs: [...epochs.values()],
      claimCount: claimed.size,
      slashedCount: slashed.size,
    };
    void E(storageNode).setValue(JSON.stringify(snapshot)).catch(() => {});
  };

  const makeFundPoolInvitation = () =>
    zcf.makeInvitation(
      (seat, offerArgs) => {
        const poolId = String(offerArgs?.poolId || 'protocol');
        const giveAmt = seat.getAmountAllocated('Asset', assetBrand);
        if (AmountMath.isEmpty(giveAmt)) {
          seat.fail(new Error('deposit amount must be positive'));
          return 'empty';
        }
        zcf.atomicRearrange(harden([[seat, poolSeat, { Asset: giveAmt }]]));
        poolBalances.set(poolId, (poolBalances.get(poolId) ?? 0n) + giveAmt.value);
        seat.exit();
        publish();
        return `funded:${poolId}:${giveAmt.value}`;
      },
      'fundUbiPool',
      undefined,
      M.splitRecord({ give: { Asset: M.any() } }),
    );

  const publicFacet = Far('UbiPoolPublicFacet', {
    makeFundPoolInvitation,
    getBalance: () => String(poolSeat.getAmountAllocated('Asset', assetBrand).value),
  });

  const creatorFacet = Far('UbiPoolCreatorFacet', {
    registerEpoch: (ep) => {
      const key = `${ep.poolId}:${Number(ep.epoch)}`;
      epochs.set(key, {
        poolId: String(ep.poolId),
        epoch: Number(ep.epoch),
        amountPerMember: String(ep.amountPerMember),
        epochBudgetUist: String(ep.epochBudgetUist),
        remainingUist: String(ep.epochBudgetUist),
        epochStartMs: Number(ep.epochStartMs),
        epochEndMs: Number(ep.epochEndMs),
      });
      publish();
      return key;
    },
    slashAccount: (accountId) => {
      slashed.add(String(accountId));
      publish();
    },
    makeClaimInvitation: () =>
      zcf.makeInvitation(
        async (seat, offerArgs) => {
          const { poolId, epoch, claimerAccountId, amount, payoutAddr } = offerArgs || {};
          if (!poolId || epoch == null || !claimerAccountId || !amount || !payoutAddr) {
            seat.fail(new Error('poolId, epoch, claimerAccountId, amount, payoutAddr required'));
            return 'invalid-args';
          }
          if (slashed.has(String(claimerAccountId))) {
            seat.fail(new Error('account slashed for Sybil violation'));
            return 'slashed';
          }
          const epKey = `${poolId}:${Number(epoch)}`;
          const ep = epochs.get(epKey);
          if (!ep) {
            seat.fail(new Error(`epoch not registered: ${epKey}`));
            return 'no-epoch';
          }
          if (timerService) {
            const ts = await E(timerService).getCurrentTimestamp();
            const nowMs = Number(ts.absValue) * 1000;
            if (nowMs < ep.epochStartMs || nowMs > ep.epochEndMs) {
              seat.fail(new Error('epoch outside active time window'));
              return 'epoch-expired';
            }
          }
          const claimKey = `${epKey}:${claimerAccountId}`;
          if (claimed.has(claimKey)) {
            seat.fail(new Error('already claimed for this epoch'));
            return 'already-claimed';
          }
          if (!/^\d+$/.test(String(amount))) {
            seat.fail(new Error('invalid amount format'));
            return 'invalid-amount';
          }
          const reqVal = BigInt(amount);
          if (reqVal <= 0n || reqVal > BigInt(ep.amountPerMember)) {
            seat.fail(new Error('claim amount exceeds governed amountPerMember'));
            return 'exceeds-per-member';
          }
          const remVal = BigInt(ep.remainingUist);
          if (reqVal > remVal) {
            seat.fail(new Error('epoch budget exhausted'));
            return 'budget-exhausted';
          }
          const poolBal = poolBalances.get(String(poolId)) ?? 0n;
          if (poolBal < reqVal) {
            seat.fail(new Error(`insufficient pool balance for ${poolId}`));
            return 'insufficient-pool';
          }

          const payout = AmountMath.make(assetBrand, reqVal);
          if (namesByAddress) {
            const { zcfSeat: pSeat, userSeat } = zcf.makeEmptySeatKit();
            zcf.atomicRearrange(harden([[poolSeat, pSeat, { Asset: payout }]]));
            pSeat.exit();
            const pmt = await E(userSeat).getPayout('Asset');
            const depositFacet = await E(namesByAddress).lookup(String(payoutAddr), 'depositFacet');
            await E(depositFacet).receive(pmt);
          } else {
            zcf.atomicRearrange(harden([[poolSeat, seat, { Asset: payout }]]));
          }
          poolBalances.set(String(poolId), poolBal - reqVal);
          ep.remainingUist = String(remVal - reqVal);
          claimed.add(claimKey);
          seat.exit();
          publish();
          return `claimed:${reqVal}`;
        },
        'claimUbi',
      ),
  });

  publish();
  return harden({ publicFacet, creatorFacet });
};
harden(start);
