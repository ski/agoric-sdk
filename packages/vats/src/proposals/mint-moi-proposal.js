// @ts-check
/**
 * mint-moi-proposal.js — one-shot core-eval: mint MOI's ENTIRE lifetime supply into a durably-held purse,
 * register the issuer/brand with the board, publish everything to vstorage — then let the mint fall out of
 * scope. A core-eval's function scope is not durable state; nothing here stores `mint` anywhere reachable (no
 * baggage, no promise-space `produce`), so once this function returns, the mint capability is unreachable and
 * MOI's supply is permanently fixed. No governance, no future "just mint a bit more" — that authority is
 * destroyed by construction, not merely unused (ADR 0106/0108/#241's "zero ongoing holders" decision).
 *
 * CORRECTED (2026-09-14, discovered live): the first version of this proposal tried to deliver the mint
 * straight into a destination address's SMART WALLET (`namesByAddress` -> `depositFacet`). That hit the exact
 * same platform gap ADR 0107 fixed for ammPool's LP tokens: a smart wallet can't auto-create a purse for a
 * brand it's never seen, and unlike ammPool's LP brand, there is no way to call `suggestIssuer` for a brand
 * that doesn't exist yet -- chicken and egg, since suggestIssuer needs a real issuer/board-id as input. Two
 * failed attempts on the WSL dev chain each silently minted-then-dropped a whole, now-orphaned MOI brand
 * (harmless on a dev chain destined for re-genesis, but not a pattern to repeat).
 *
 * Fixed: mint into a PURSE this function creates and holds itself (`E(issuer).makeEmptyPurse()` -- no
 * wallet-brand-recognition restriction applies to a plain ERTP purse the code directly owns), then `produce`
 * that PURSE into the `instance` promise-space namespace (`instance.produce.moiTreasuryPurse`) -- the SAME
 * generic dynamic-extension slot `instance.produce.ammPool` already uses (a made-up sibling namespace like
 * `moiMint` is NOT wired into the permit-checking machinery and fails with an object-template mismatch; only
 * `instance` is a recognized arbitrary-key namespace here, discovered live the hard way). A later, SEPARATE
 * core-eval (once the real destination
 * wallet has run `suggestIssuer` for the now-published MOI issuer) withdraws from this purse and delivers it
 * -- decoupling "mint the value" from "get a wallet ready to receive it," so neither step blocks the other and
 * nothing is lost to a purse-creation race.
 *
 * privateArgs: none. options: { totalSupply (bigint-as-string, uMOI) }
 */
import { E } from '@endo/far';
import { makeIssuerKit, AmountMath, AssetKind } from '@agoric/ertp';

export const mintMoi = async (permittedPowers, { options }) => {
  const {
    consume: { chainStorage },
    namedVat: {
      consume: { board: vatBoard },
    },
    instance: {
      // @ts-expect-error dynamic extension to the promise space -- reusing the SAME `instance` namespace
      // ammPool's own deploy already proved works for holding an arbitrary dynamically-produced Passable
      // (a Zoe instance there, a Purse here -- both are just remotables to this machinery).
      produce: { moiTreasuryPurse: produceTreasuryPurse },
    },
  } = permittedPowers;
  const { totalSupply } = options;
  if (!totalSupply) throw Error('options { totalSupply } required');

  const board = await E(vatBoard).getBoard();

  // The one and only mint. Scoped to this function; never assigned to `produce`, never stashed in baggage.
  const { mint, issuer, brand } = makeIssuerKit('MOI', AssetKind.NAT, harden({ decimalPlaces: 6 }));
  const payment = mint.mintPayment(AmountMath.make(brand, BigInt(totalSupply)));

  // Hold the minted value in a purse WE own -- no smart wallet involved, so no "unknown brand" restriction.
  const holdingPurse = await E(issuer).makeEmptyPurse();
  await E(holdingPurse).deposit(payment);
  produceTreasuryPurse.reset();
  produceTreasuryPurse.resolve(holdingPurse);
  console.log(`mint-moi: minted ${totalSupply} uMOI into a durably-held purse (moiMint.treasuryPurse)`);

  const issuerBoardId = await E(board).getId(issuer);
  const brandBoardId = await E(board).getId(brand);

  // NOTE: no Date.now() here -- SES lockdown disables it in vat code (non-deterministic), and using it threw
  // a TypeError that silently ate two earlier attempts at this exact line (discovered live).
  const storageNode = await E(chainStorage).makeChildNode('moimoiMoi');
  await E(storageNode).setValue(JSON.stringify({
    totalSupply: String(totalSupply),
    issuerBoardId,
    brandBoardId,
  }));
  console.log(`mint-moi: published issuerBoardId=${issuerBoardId} brandBoardId=${brandBoardId} to published.moimoiMoi`);

  // `mint` goes out of scope here. No further code in this module, this vat, or any other ever holds a
  // reference to it -- MOI's supply is now permanently fixed at `totalSupply`, forever. The VALUE survives
  // (in the purse, now in the promise space); the AUTHORITY TO CREATE MORE does not.
};
harden(mintMoi);

export const getManifestForMintMoi = (_powers, options) =>
  harden({
    manifest: {
      [mintMoi.name]: {
        consume: { chainStorage: true },
        namedVat: { consume: { board: 'board' } },
        instance: { produce: { moiTreasuryPurse: true } },
      },
    },
    options,
  });
