/* global E, harden */
/// <reference types="@agoric/vats/src/core/core-eval-env"/>
// issue #255 (revised) — moimoi's own IST-denominated treasury, minted via feeMintAccess + centralSupply
// (the same mechanism fund-pool-coreeval.js already uses to fund the provisionPool). No new brand: IST is
// already agoricNames-registered and every smart wallet already auto-creates an IST purse, so this deposits
// straight into the destination's bank purse — no suggestIssuer two-step needed (that dance was only required
// for MOI, a brand nobody's wallet had ever seen). "MOI" stays the UI's display name for this same IST asset.
const DEST_ADDRESS = 'agoric1peuslhslj5jz9fx7r0urt9xgnqlk2q8x96kn7k'; // bootstrap (dev key held this session, per ADR 0108's custody precedent)
const AMOUNT_UIST = 21000000000000n; // 21,000,000 IST @ 6 decimals

const run = async powers => {
  const { consume: { feeMintAccess: fmaP, zoe, agoricNames, bankManager } } = powers;
  const [feeMintAccess, zoeService, names, bankMgr] = await Promise.all([fmaP, zoe, agoricNames, bankManager]);
  const istBrand = await E(names).lookup('brand', 'IST');
  const centralSupply = await E(names).lookup('installation', 'centralSupply');
  const mintIST = async value => {
    const { creatorFacet } = await E(zoeService).startInstance(
      centralSupply, {}, { bootstrapPaymentValue: BigInt(value) }, harden({ feeMintAccess }),
    );
    return E(creatorFacet).getBootstrapPayment();
  };
  const bank = await E(bankMgr).getBankForAddress(DEST_ADDRESS);
  const purse = await E(bank).getPurse(istBrand);
  await E(purse).deposit(await mintIST(AMOUNT_UIST));
  console.log('mint-treasury: minted 21,000,000 IST (moimoi treasury) into', DEST_ADDRESS);
};
run;
