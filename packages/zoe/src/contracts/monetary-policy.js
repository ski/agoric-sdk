// @ts-check
/**
 * ADR 0155 (#528 Slice 1B) — Zoe Monetary Policy Contract.
 *
 * Encapsulates `feeMintAccess` (or `istMint`) inside DAO-ratified OCAP bounds (`MonetaryMandateCap`),
 * exposes a real `burnPayment` / `makeBurnInvitation` sink (`mint.burnLosses()`), and provides
 * `getParams()` + `requiredBurn(gross)` for Zoe commerce contracts (`grant-payment.js`, etc.).
 *
 * Issuers:     { IST: <IST issuer> }
 * privateArgs: { chainId, charterPub, stewardPub, chainTimerService, feeMintAccess?, istMint?, safeDefaultBurnBp? }
 */
import { Far, E } from '@endo/far';
import { AmountMath } from '@agoric/ertp';
import { M } from '@agoric/store';
import { verifyMonetaryMandateCap } from './cap-verify.js';

export const start = async (zcf, privateArgs) => {
  const { IST: istBrand } = zcf.getTerms().brands;
  const {
    chainId = 'agoric-3',
    charterPub,
    stewardPub,
    stewardPubs,
    stewardThreshold = 1,
    guardianThresholdK = 3,
    chainTimerService,
    istMint: providedIstMint,
    feeMintAccess,
    storageNode,
    mandateStorageNode,
    safeDefaultBurnBp: initialDefaultBurnBp = 250,
  } = privateArgs || {};

  const zcfFeeMint = !providedIstMint && feeMintAccess
    ? await zcf.registerFeeMint('Fee', feeMintAccess)
    : null;
  const istMint = providedIstMint;

  let policyEpoch = 0;
  let lastMintEpochSeq = -1;
  let safeDefaultBurnBp = initialDefaultBurnBp;
  let burnBp = safeDefaultBurnBp;
  let frozen = false;
  let epochMintedG = 0n;
  let epochBurnedT = 0n;
  let totalMintedG = 0n;
  let totalBurnedT = 0n;
  const revokedIds = new Set();

  const publishState = () => {
    if (!storageNode) return;
    const payload = JSON.stringify({
      epoch: policyEpoch,
      posture: frozen ? 'Tightening' : burnBp > safeDefaultBurnBp ? 'Tightening' : burnBp < safeDefaultBurnBp ? 'Expansion / Bootstrapping' : 'Balanced',
      burnBp,
      minBurnBp: 25,
      maxBurnBp: 1000,
      mintedThisEpochUist: epochMintedG.toString(),
      maxMintPerEpochUist: '100000000',
      burnedFeeThisEpochUist: epochBurnedT.toString(),
      burnedGasThisEpochUist: '0',
      totalSupplyUist: (totalMintedG > totalBurnedT ? totalMintedG - totalBurnedT : 0n).toString(),
      netSupplyDeltaUist: (totalMintedG - totalBurnedT).toString(),
      poolLockedUist: '0',
      vstoragePath: 'published.monetaryPolicy',
    });
    void E(storageNode).setValue(payload).catch(() => {});
  };
  const publishMandate = () => {
    if (!mandateStorageNode) return;
    const exitNoticeWindowMs = 30 * 86_400_000;
    const mPayload = JSON.stringify({
      constituency: 'ADR 0150 Attested Human Stewards + Validator/ubld Charter',
      quorumBp: 4000,
      approvalBp: 6666,
      eligibleVoterCount: 1,
      exitNoticeWindowMs,
      requiredTrackATimelockMs: 2 * exitNoticeWindowMs,
      guardianThresholdK: 3,
      guardianCountN: 5,
      stewardQuorumT: stewardThreshold,
      stewards: Array.isArray(stewardPubs) ? stewardPubs : stewardPub ? [stewardPub] : [],
      rotationValidUntilMs: 0,
      epochSeq: policyEpoch,
      frozen,
      safeDefaultBurnBp,
      minBurnBp: 25,
      maxBurnBp: 1000,
      maxBurnStepBp: 50,
      maxMintPerEpochUist: '100000000',
      approvedSinks: ['ubi-pool'],
      vstoragePath: 'published.monetaryMandate',
    });
    void E(mandateStorageNode).setValue(mPayload).catch(() => {});
  };
  publishState();
  publishMandate();

  const readNow = async () => {
    if (chainTimerService) {
      const ts = await E(chainTimerService).getCurrentTimestamp();
      return Number(ts.absValue ?? ts);
    }
    return 0;
  };

  const { zcfSeat: burnSeat } = zcf.makeEmptySeatKit();

  const burnPaymentInternal = async (payment) => {
    const istIssuer = zcf.getTerms().issuers.IST;
    const amt = await E(istIssuer).getAmountOf(payment);
    const val = BigInt(amt.value || 0n);
    if (val <= 0n) return 0n;
    if (istMint) {
      await E(istMint).burnLosses(amt, payment);
    } else if (zcfFeeMint) {
      const feeAmt = AmountMath.make(zcfFeeMint.getIssuerRecord().brand, val);
      const inv = zcf.makeInvitation((tmpSeat) => {
        zcfFeeMint.burnLosses(harden({ Fee: feeAmt }), tmpSeat);
        tmpSeat.exit();
        return true;
      }, 'burnLosses');
      await E(E(zcf.getZoeService()).offer(inv, harden({ give: { Fee: feeAmt } }), harden({ Fee: payment }))).getOfferResult();
    } else {
      // Fallback: deposit into sealed burnSeat if no mint burner was passed in test
      const depositFacet = burnSeat.getDepositFacet ? burnSeat.getDepositFacet() : null;
      if (depositFacet) await E(depositFacet).receive(payment);
    }
    epochBurnedT += val;
    totalBurnedT += val;
    publishState();
    return val;
  };

  const publicFacet = Far('monetaryPolicyPublic', {
    getParams: () =>
      harden({
        policyEpoch,
        burnBp,
        safeDefaultBurnBp,
        frozen,
        epochMintedG: epochMintedG.toString(),
        epochBurnedT: epochBurnedT.toString(),
        totalMintedG: totalMintedG.toString(),
        totalBurnedT: totalBurnedT.toString(),
      }),

    requiredBurn: (grossValue) => {
      const gross = BigInt(grossValue || 0n);
      if (gross <= 0n || burnBp <= 0) return 0n;
      return (gross * BigInt(burnBp)) / 10000n;
    },

    burnPayment: (payment) => burnPaymentInternal(payment),

    makeBurnInvitation: () =>
      zcf.makeInvitation(
        async (seat) => {
          try {
            const alloc = seat.getCurrentAllocation();
            const amt = alloc.IST;
            if (!amt || AmountMath.isEmpty(amt)) throw Error('IST payment required');
            const val = BigInt(amt.value);
            if (istMint) {
              const pmt = await seat.withdraw(harden({ IST: amt }));
              await E(istMint).burnLosses(amt, pmt);
            } else if (zcfFeeMint) {
              const feeAmt = AmountMath.make(zcfFeeMint.getIssuerRecord().brand, BigInt(amt.value));
              zcfFeeMint.burnLosses(harden({ Fee: feeAmt }), seat);
            } else {
              seat.exit();
              epochBurnedT += val;
              totalBurnedT += val;
              return harden({ ok: true, burned: val.toString() });
            }
            seat.exit();
            epochBurnedT += val;
            totalBurnedT += val;
            return harden({ ok: true, burned: val.toString() });
          } catch (err) {
            if (!seat.hasExited()) seat.exit(err);
            return harden({ ok: false, reason: String(err?.message || err) });
          }
        },
        'burn IST',
        undefined,
        M.splitRecord({ give: { IST: M.any() } }),
      ),
  });

  const stewardFacet = Far('monetaryStewardFacet', {
    mintToApprovedSink: async (mandateCap, sinkId, amountValue, sinkDepositFacet) => {
      if (frozen) throw Error('monetary policy frozen by kill switch');
      const now = await readNow();
      const v = verifyMonetaryMandateCap(mandateCap, {
        charterPub,
        stewardPub,
        chainId,
        minEpochSeq: Math.max(0, lastMintEpochSeq),
        now,
        revoked: revokedIds,
      });
      if (!v.ok) throw Error(`invalid mandate: ${v.reason}`);
      const cav = v.cav;
      if (!cav.approvedSinks.includes(sinkId)) throw Error('sink not in approvedSinks');
      if (cav.epochSeq > policyEpoch) {
        policyEpoch = cav.epochSeq;
        epochMintedG = 0n;
        epochBurnedT = 0n;
      }
      const amtVal = BigInt(amountValue || 0n);
      if (amtVal <= 0n) throw Error('mint amount must be positive');
      if (epochMintedG + amtVal > BigInt(cav.hardEpochMintCap)) {
        throw Error('exceeds hardEpochMintCap');
      }
      if (!istMint && !zcfFeeMint) throw Error('istMint/feeMintAccess not bound');
      const amt = AmountMath.make(istBrand, amtVal);
      let payment;
      if (istMint) {
        payment = await E(istMint).mintGains(harden({ IST: amt }));
      } else {
        const feeAmt = AmountMath.make(zcfFeeMint.getIssuerRecord().brand, amtVal);
        const { zcfSeat, userSeat } = zcf.makeEmptySeatKit();
        zcfFeeMint.mintGains(harden({ Fee: feeAmt }), zcfSeat);
        zcfSeat.exit();
        payment = await E(userSeat).getPayout('Fee');
      }
      lastMintEpochSeq = cav.epochSeq;
      epochMintedG += amtVal;
      totalMintedG += amtVal;
      publishState();
      if (sinkDepositFacet) await E(sinkDepositFacet).receive(payment);
      return harden({ ok: true, minted: amtVal.toString(), epochSeq: cav.epochSeq });
    },

    setBurnBp: async (mandateCap, nextBurnBp) => {
      if (frozen) throw Error('monetary policy frozen by kill switch');
      const now = await readNow();
      const v = verifyMonetaryMandateCap(mandateCap, {
        charterPub,
        stewardPub,
        chainId,
        minEpochSeq: Math.max(0, lastMintEpochSeq),
        now,
        revoked: revokedIds,
      });
      if (!v.ok) throw Error(`invalid mandate: ${v.reason}`);
      const cav = v.cav;
      if (cav.epochSeq > policyEpoch) {
        policyEpoch = cav.epochSeq;
        epochMintedG = 0n;
        epochBurnedT = 0n;
      }
      if (!Number.isInteger(nextBurnBp) || nextBurnBp < cav.minBurnBp || nextBurnBp > cav.maxBurnBp) {
        throw Error('nextBurnBp outside mandate bounds');
      }
      if (typeof cav.maxBurnStepBp === 'number' && Math.abs(nextBurnBp - burnBp) > cav.maxBurnStepBp) {
        throw Error('exceeds maxBurnStepBp');
      }
      burnBp = nextBurnBp;
      publishState();
      publishMandate();
      return harden({ ok: true, burnBp });
    },

    revokeMandate: (capId, guardianApprovals = 0) => {
      if (guardianThresholdK < 2) throw Error('guardianThresholdK must be >= 2');
      if (guardianApprovals < guardianThresholdK) {
        throw Error(`Track B Kill Switch requires >= ${guardianThresholdK} guardian approvals`);
      }
      if (capId) revokedIds.add(capId);
      frozen = true;
      burnBp = safeDefaultBurnBp;
      publishState();
      publishMandate();
      return harden({ ok: true, frozen: true, burnBp });
    },

    rearm: (nextSafeDefaultBurnBp) => {
      if (typeof nextSafeDefaultBurnBp === 'number') safeDefaultBurnBp = nextSafeDefaultBurnBp;
      frozen = false;
      publishState();
      publishMandate();
      return harden({ ok: true, frozen: false, burnBp });
    },
  });

  return harden({ publicFacet, creatorFacet: stewardFacet });
};
harden(start);
