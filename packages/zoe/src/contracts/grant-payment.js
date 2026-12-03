// @ts-check
/**
 * grant-payment — the offer-safe payment rail for PRICED CAPS (ADR 0036).
 *
 * Today moimoi's priced caps (subscribe, paywalled read, pay-to-remix, pay-to-comment, pay-to-follow, resale,
 * refund) pay via a client-signed BARE BANK-SEND that the worker trusts on a relay's broadcast code — offer-
 * UNSAFE (an underfunded payer's send fails at execution yet the worker still issues the cap + credits income;
 * a phantom credit, observed live). This contract replaces that rail: the buyer escrows `Price` in a Zoe offer,
 * the contract pays out the worker-computed split (recipient net + protocol cut + resale creator royalty) to
 * every payee's REAL account (address → depositFacet via `namesByAddress`), and mints the buyer a `Receipt`
 * {grantId} as on-chain proof. Offer-safe by construction:
 *   - underpay (give < split total) → the rearrange can't satisfy → the seat exits with error → FULL refund,
 *     no payout, no receipt (Invariant 1: no payment, no cap);
 *   - overpay → exactly the split total is taken, the remainder is refunded to the buyer;
 *   - the split is enforced atomically (total out == total in; no partial-pay-then-fail).
 * The worker issues the off-chain cap + credits income ONLY against a seated offer (the Receipt / seat result),
 * never a broadcast code. The split policy is computed off-chain (priceSplit / resaleSplit); the contract only
 * enforces offer-safe atomic distribution — the same division of labour as royalty-market's N-way license split.
 *
 * Issuers:     { Price: <IST issuer> }
 * privateArgs: { namesByAddress }  — resolves <address> → depositFacet.
 */
import { Far, E } from '@endo/far';
import { AmountMath, AssetKind } from '@agoric/ertp';
import { atomicRearrange, withdrawFromSeat } from '../contractSupport/index.js';
import { M } from '@agoric/store';

export const start = async (zcf, privateArgs) => {
  const { Price: priceBrand } = zcf.getTerms().brands;
  const { namesByAddress, monetaryPolicy } = privateArgs;

  const receiptMint = await zcf.makeZCFMint('Receipt', AssetKind.SET);
  const { brand: receiptBrand } = receiptMint.getIssuerRecord();
  const depositFacetFor = address => E(namesByAddress).lookup(address, 'depositFacet');

  // give Price; the want (Receipt) is optional — offer-safety protects the give regardless.
  const payProposalShape = M.splitRecord({ give: { Price: M.any() } });

  const publicFacet = Far('grantPayment', {
    /** Pay for a priced cap. offerArgs: { grantId, recipients: [{ address, value }] } — `recipients` is the
     *  off-chain split (net + protocol cut + any resale royalty). The contract enforces offer-safe distribution
     *  and mints a Receipt {grantId, total}. */
    makePayInvitation: () =>
      zcf.makeInvitation(
        async (buyerSeat, offerArgs) => {
          // ROBUSTNESS: always settle the seat so a throw can't freeze the shared wallet; the swap is offer-safe.
          try {
            const { grantId, recipients, burnValue = '0' } = offerArgs || {};
            if (!grantId) throw Error('grantId required');
            const rs = (recipients || []).map(r => harden({ address: r.address, value: BigInt(r.value) }));
            const burnAmt = BigInt(burnValue || '0');
            if (burnAmt < 0n) throw Error('burnValue must be non-negative');
            if (rs.length === 0 && burnAmt === 0n) throw Error('at least one recipient required');
            if (rs.some(r => r.value < 0n)) throw Error('recipient values must be non-negative');
            const recipientsTotal = rs.reduce((s, r) => s + r.value, 0n);
            const total = recipientsTotal + burnAmt;
            if (total <= 0n) throw Error('split total must be positive');

            // ADR 0155 — When Monetary Policy Contract is wired, enforce burnAmt >= requiredBurn(total).
            if (monetaryPolicy) {
              const minBurn = BigInt(await E(monetaryPolicy).requiredBurn(total));
              if (burnAmt < minBurn) {
                throw Error(`insufficient protocol burn: got ${burnAmt}, required >= ${minBurn}`);
              }
            }

            // OFFER SAFETY (1/2): resolve EVERY payee's depositFacet BEFORE taking the buyer's Price. An
            // unresolvable recipient (e.g. an un-provisioned address) throws HERE — before any rearrange — so
            // the catch exits the buyer seat with the error and Zoe refunds the full give. This is the hardening:
            // the Price can never be taken-then-orphaned because a payout target couldn't be paid.
            const facets = await Promise.all(rs.map(async r => {
              try {
                return await depositFacetFor(r.address); // E(namesByAddress).lookup(addr, 'depositFacet')
              } catch (e) {
                throw Error(`unpayable recipient ${r.address} (no depositFacet — provision the account first)`);
              }
            }));

            // OFFER SAFETY (2/2): take EXACTLY the split total into `proceeds`; any overpayment stays with the
            // buyer (refunded on exit). If the buyer gave less than `total`, atomicRearrange cannot satisfy the
            // move and throws → the catch exits the seat with the error → Zoe refunds the full give, no receipt.
            const receipt = AmountMath.make(receiptBrand, harden([{ grantId, total }]));
            const { zcfSeat: tmp } = zcf.makeEmptySeatKit();
            const { zcfSeat: proceeds } = zcf.makeEmptySeatKit();
            receiptMint.mintGains(harden({ Receipt: receipt }), tmp);
            atomicRearrange(
              zcf,
              harden([
                [buyerSeat, proceeds, { Price: AmountMath.make(priceBrand, total) }],
                [tmp, buyerSeat, { Receipt: receipt }],
              ]),
            );
            buyerSeat.exit();
            tmp.exit();

            // distribute the proceeds to every (pre-resolved) payee — withdraw then deposit to the real account,
            // and extinguish any protocol burn leg via monetaryPolicy.
            const payments = [];
            for (const r of rs) {
              payments.push(await withdrawFromSeat(zcf, proceeds, harden({ Price: AmountMath.make(priceBrand, r.value) })));
            }
            const burnPmt = burnAmt > 0n
              ? await withdrawFromSeat(zcf, proceeds, harden({ Price: AmountMath.make(priceBrand, burnAmt) }))
              : null;
            proceeds.exit();
            await Promise.all(facets.map((facet, i) => E(facet).receive(payments[i].Price)));
            if (burnPmt && monetaryPolicy) await E(monetaryPolicy).burnPayment(burnPmt.Price);
            return harden({ ok: true, grantId, total, burned: burnAmt.toString() });
          } catch (err) {
            if (!buyerSeat.hasExited()) buyerSeat.exit(err); // exit with error → Zoe refunds the give
            return harden({ ok: false, reason: `pay error: ${err && err.message ? err.message : String(err)}` });
          }
        },
        'pay for grant',
        undefined,
        payProposalShape,
      ),
  });

  return harden({ publicFacet });
};
harden(start);
