// @ts-check
/**
 * Core-eval proposal (issue #252): register a REAL IBC-bridged denom as a fresh ERTP issuer + vbank asset on
 * moimoi's chain. Mirrors the standard `addBankAssets` shape (packages/vats/src/core/basic-behaviors.js) used
 * for BLD/IST at genesis -- reuses the SAME already-installed `mintHolder` installation to mint a bank-backed
 * issuer kit, then registers it via `E(bankManager).addAsset(denom, keyword, proposedName, kit)`. Unlike the
 * MOI mint (ADR 0108, deliberately NOT agoricNames-registered), `addAsset` itself publishes to the vbankAsset
 * nameAdmin -- so this asset shows up in `agoricNames.vbankAsset`/`agoricNames.issuer` automatically, no
 * special-cased lookup needed on the relay side (unlike moimoiMoi).
 *
 * options: { denom (the real ibc/<hash> string), keyword, proposedName }
 */
import { E } from '@endo/far';

export const registerIbcAsset = async (permittedPowers, { options }) => {
  const {
    consume: { bankManager, startUpgradable },
    installation: {
      consume: { mintHolder },
    },
    namedVat: {
      consume: { board: vatBoard },
    },
  } = permittedPowers;
  const { denom, keyword, proposedName } = options;
  if (!denom || !keyword || !proposedName) {
    throw Error('options { denom, keyword, proposedName } required');
  }

  const board = await E(vatBoard).getBoard();
  const terms = harden({
    keyword,
    assetKind: 'nat',
    displayInfo: { decimalPlaces: 6 },
  });
  const { creatorFacet: mint, publicFacet: issuer } = await E(startUpgradable)({
    installation: mintHolder,
    label: keyword,
    terms,
  });
  const brand = await E(issuer).getBrand();
  const kit = harden({ mint, issuer, brand });

  const bankMgr = await bankManager;
  await E(bankMgr).addAsset(denom, keyword, proposedName, kit);

  const issuerBoardId = await E(board).getId(issuer);
  const brandBoardId = await E(board).getId(brand);
  console.log(
    `register-ibc-asset: registered ${denom} as ${keyword} (${proposedName}), issuerBoardId=${issuerBoardId} brandBoardId=${brandBoardId}`,
  );
};
harden(registerIbcAsset);

export const getManifestForRegisterIbcAsset = (_powers, options) =>
  harden({
    manifest: {
      [registerIbcAsset.name]: {
        consume: { bankManager: true, startUpgradable: true },
        installation: { consume: { mintHolder: true } },
        namedVat: { consume: { board: 'board' } },
      },
    },
    options,
  });
