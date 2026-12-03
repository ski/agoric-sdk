// @ts-check
/**
 * royalty-market — the feature-0001 money layer as a Zoe contract (on-chain shape), now N-WAY.
 *
 * A post is listed (by id) for a price with a RECIPIENT LIST — each `{ address, value }` a payee and their
 * absolute IST cut, summing to the price. A buyer pays IST and receives a License (an NFT the contract
 * mints); the payment splits offer-safely and is paid to every recipient's REAL account (address →
 * depositFacet via `namesByAddress`). This generalizes the proven 2-way split (creator + protocol) to the
 * whole remix lineage (the depth-invariant φ + r + C split, feature 0001) — the SPLIT POLICY is computed
 * off-chain; the contract only enforces offer-safe atomic distribution (no license without payment; an
 * underpayer is refunded; total out ≤ price in).
 *
 * Issuers:     { Price: <IST issuer> }
 * privateArgs: { namesByAddress }  — to resolve <address> → depositFacet.
 */
import { Far, E } from '@endo/far';
import { AmountMath, AssetKind } from '@agoric/ertp';
import { atomicRearrange, withdrawFromSeat } from '../contractSupport/index.js';
import { M } from '@agoric/store';
import { redirectRecipients } from './royalty-redirect.js';

export const start = async (zcf, privateArgs) => {
  const { Price: priceBrand } = zcf.getTerms().brands;
  // `lending` is the lending registry's publicFacet (a remotable), bound at deploy. The contract-side redirect
  // asks it IN-VAT where a liened post's owner-cut should go. No lending bound (standalone) = no redirects.
  const { namesByAddress, lending, agoricNames, monetaryPolicy } = privateArgs;
  const redirectFor = lending ? (postId) => E(lending).redirectFor({ postId }) : async () => null;

  const licenseMint = await zcf.makeZCFMint('License', AssetKind.SET);
  const { brand: licenseBrand } = licenseMint.getIssuerRecord();

  const depositFacetFor = address => E(namesByAddress).lookup(address, 'depositFacet');

  // ADR 0031 §4 / 0011 — AT-SOURCE auto-route: a lineage recipient TAGGED with `marketId` (a creator who opted in,
  // set by the worker) has their royalty cut deposited STRAIGHT into their creatorMarket reserve (lifting NAV for
  // their backers) instead of bank-sent to their wallet — the editionMarket does the same on mint. A LIENED
  // owner-cut is redirected to the (anonymous) lender by redirectRecipients FIRST, and that strips the marketId, so
  // liened income NEVER routes (preserves ADR 0030 holder-unlinkability). THROWS on no market / no investors / no
  // agoricNames → the caller bank-sends instead, so income is never stranded.
  const zoe = zcf.getZoeService();
  const routeToReserve = async (marketId, value, pricePayment) => {
    if (!agoricNames) throw Error('agoricNames unavailable — cannot resolve creatorMarket');
    const cm = await E(zoe).getPublicFacet(await E(agoricNames).lookup('instance', 'creatorMarket'));
    const seat = E(zoe).offer(await E(cm).makeRouteIncomeInvitation(), harden({ give: { Income: AmountMath.make(priceBrand, value) } }), harden({ Income: pricePayment }), harden({ market: marketId }));
    const r = await E(seat).getOfferResult(); // throws if the market is missing / has 0 supply
    if (!r || r.ok !== true) throw Error('routeIncome did not settle');
  };

  /** @type {Map<string, { priceValue: bigint, recipients: { address: string, value: bigint }[] }>} */
  const listings = new Map();
  const buyProposalShape = M.splitRecord({ give: { Price: M.any() } });

  /** List a post with the full payout split. `recipients` = [{ address, value }] summing to priceValue
   *  (the off-chain depth-invariant split: protocol fee + each lineage member's cut). */
  const doList = (postId, priceValue, recipients, ownerAddress) => {
    const price = BigInt(priceValue);
    const rs = recipients.map(r => harden({ address: r.address, value: BigInt(r.value), ...(r.marketId ? { marketId: r.marketId } : {}) }));
    const total = rs.reduce((s, r) => s + r.value, 0n);
    if (total !== price) throw Error(`recipients sum ${total} !== price ${price}`);
    if (rs.length === 0) throw Error('at least one recipient required');
    // ownerAddress tags WHICH recipient is the post owner, so a lien can redirect just that cut at buy time.
    listings.set(postId, harden({ priceValue: price, recipients: rs, ownerAddress }));
  };

  const publicFacet = Far('royaltyMarket', {
    list: doList, // callable inside a core-eval (deploy demo)

    /** Wallet-callable listing: the platform lists a post on-chain via a no-payment offer whose offerArgs
     *  carry { postId, priceValue, recipients }. (Open in this MVP; production gates who may list.) */
    makeListInvitation: () =>
      zcf.makeInvitation(
        async (seat, offerArgs) => {
          // ROBUSTNESS (chain-wedge fix): always settle + always exit the seat so a throw can't freeze the wallet.
          try {
            const { postId, priceValue, recipients, ownerAddress } = offerArgs;
            doList(postId, priceValue, recipients, ownerAddress);
            seat.exit();
            return 'listed';
          } catch (err) {
            if (!seat.hasExited()) seat.exit();
            return harden({ ok: false, reason: `list error: ${err && err.message ? err.message : String(err)}` });
          }
        },
        'list post',
      ),

    makeBuyInvitation: postId => {
      const listing = listings.get(postId);
      if (!listing) throw Error(`post ${postId} is not listed`);
      const { priceValue, recipients, ownerAddress } = listing;
      const price = AmountMath.make(priceBrand, priceValue);

      return zcf.makeInvitation(
        async buyerSeat => {
          // ROBUSTNESS (chain-wedge fix): the swap is offer-safe and the buyer's seat exits up front; but the
          // RESULT also awaits redirectFor (→ E(lending)) + the deposits, which could hang and freeze the shared
          // wallet. Guarantee the result settles; the atomic swap already protects the buyer's funds.
          try {
            const license = AmountMath.make(licenseBrand, harden([{ postId }]));
            const { zcfSeat: tmp } = zcf.makeEmptySeatKit();
            const { zcfSeat: proceeds } = zcf.makeEmptySeatKit();
            licenseMint.mintGains(harden({ License: license }), tmp);

            // offer-safe: take the price, give the license, atomically
            atomicRearrange(
              zcf,
              harden([
                [buyerSeat, proceeds, { Price: price }],
                [tmp, buyerSeat, { License: license }],
              ]),
            );
            buyerSeat.exit();
            tmp.exit();

            // CONTRACT-SIDE REDIRECT (private-lien): if this post is under a live lien, its owner-cut goes to the
            // lender/claim-holder — resolved IN-VAT from the lending contract, so no public lien is needed to route
            // the income. Requires the list to have tagged ownerAddress so redirectRecipients knows which cut to move.
            const redirectTo = await redirectFor(postId);
            const rawPayees = redirectRecipients(recipients, ownerAddress, redirectTo);

            // ADR 0155 Layer 5 — enforce on-chain protocol burn when monetaryPolicy is wired.
            let payees = rawPayees;
            if (monetaryPolicy) {
              const minBurn = BigInt(await E(monetaryPolicy).requiredBurn(priceValue));
              if (minBurn > 0n && minBurn < priceValue) {
                const burnPmt = await withdrawFromSeat(zcf, proceeds, harden({ Price: AmountMath.make(priceBrand, minBurn) }));
                await E(monetaryPolicy).burnPayment(burnPmt.Price);
                const distributable = priceValue - minBurn;
                let assigned = 0n;
                payees = rawPayees.map((r, idx) => {
                  const v = idx === rawPayees.length - 1
                    ? distributable - assigned
                    : (r.value * distributable) / priceValue;
                  assigned += v;
                  return harden({ ...r, value: v });
                }).filter((r) => r.value > 0n);
              }
            }

            // split the proceeds to every payee (sequential withdrawals from the one seat)
            const payments = [];
            for (const r of payees) {
              payments.push(await withdrawFromSeat(zcf, proceeds, harden({ Price: AmountMath.make(priceBrand, r.value) })));
            }
            proceeds.exit();
            // pay each payee: a marketId-tagged (named, opted-in, non-redirected) recipient AUTO-ROUTES into their
            // reserve; everyone else (ancestors, protocol, a redirected/liened cut that lost its marketId) bank-sends.
            await Promise.all(payees.map(async (r, i) => {
              if (r.marketId) { try { await routeToReserve(r.marketId, r.value, payments[i].Price); return; } catch { /* no market / 0 supply → fall through to bank-send */ } }
              await E(depositFacetFor(r.address)).receive(payments[i].Price);
            }));
            return 'license issued';
          } catch (err) {
            if (!buyerSeat.hasExited()) buyerSeat.exit(err);
            return harden({ ok: false, reason: `buy error: ${err && err.message ? err.message : String(err)}` });
          }
        },
        'buy license',
        undefined,
        buyProposalShape,
      );
    },
  });

  return harden({ publicFacet });
};
harden(start);
