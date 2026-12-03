// @ts-check
/**
 * deliver-moi-proposal.js — the second half of the MOI mint (issue #241): withdraw from the durably-held
 * purse mint-moi-proposal.js created (`instance.consume.moiTreasuryPurse` -- the same generic `instance`
 * dynamic-extension namespace `ammPool`'s own deploy uses, not a made-up sibling one; see the mint step's
 * comment for why) and deliver to a destination address's smart wallet. Run this ONLY after that address has
 * called `suggestIssuer` (ADR 0107) for MOI's issuer (published at `published.moimoiMoi.issuerBoardId` by the
 * mint step) -- otherwise this hits the exact same "cannot deposit payment with brand: no purse" error the
 * mint step was split specifically to avoid.
 *
 * Can be run for a PARTIAL amount and re-run later for more (e.g. deliver working capital to a test/sponsor
 * address now, deliver the remainder to the real treasury once the founder runs suggestIssuer for it
 * themselves, off-session, same custody model as the treasury key ceremony) -- the purse just holds whatever
 * hasn't been withdrawn yet.
 *
 * options: { amount (bigint-as-string, uMOI), destAddress }
 */
import { E } from '@endo/far';
import { AmountMath } from '@agoric/ertp';

export const deliverMoi = async (permittedPowers, { options }) => {
  const {
    consume: { namesByAddress },
    instance: {
      // @ts-expect-error dynamic extension to the promise space
      consume: { moiTreasuryPurse: treasuryPurseP },
    },
  } = permittedPowers;
  const { amount, destAddress } = options;
  if (!amount || !destAddress) throw Error('options { amount, destAddress } required');

  const treasuryPurse = await treasuryPurseP;
  const brand = await E(treasuryPurse).getAllegedBrand();
  const payment = await E(treasuryPurse).withdraw(AmountMath.make(brand, BigInt(amount)));

  const depositFacet = await E(namesByAddress).lookup(destAddress, 'depositFacet');
  await E(depositFacet).receive(payment);
  console.log(`deliver-moi: delivered ${amount} uMOI to ${destAddress}`);
};
harden(deliverMoi);

export const getManifestForDeliverMoi = (_powers, options) =>
  harden({
    manifest: {
      [deliverMoi.name]: {
        consume: { namesByAddress: true },
        instance: { consume: { moiTreasuryPurse: true } },
      },
    },
    options,
  });
