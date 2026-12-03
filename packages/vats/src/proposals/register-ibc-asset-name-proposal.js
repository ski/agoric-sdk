// @ts-check
/**
 * Follow-up to register-ibc-asset-proposal.js (issue #252). `E(bankManager).addAsset(...)` called at RUNTIME
 * (not genesis) only publishes into `agoricNames.vbankAsset` (denom-keyed) -- it does NOT also register the
 * issuer/brand by human NAME into `agoricNames.issuer`/`agoricNames.brand`, unlike genesis-time registration
 * (basic-behaviors.js's addBankAssets calls `produceIssuer.BLD.resolve(...)` directly for BLD/IST). Anything
 * that resolves an issuer by keyword -- e.g. ammPool's openPool via the relay -- needs this name-keyed entry
 * too. Recovers the already-registered issuer/brand Remotables by board ID (from the prior proposal's console
 * output) and publishes them into agoricNames by name.
 *
 * options: { keyword, issuerBoardId, brandBoardId }
 */
import { E } from '@endo/far';

export const registerIbcAssetName = async (permittedPowers, { options }) => {
  const {
    consume: { agoricNamesAdmin },
    namedVat: {
      consume: { board: vatBoard },
    },
  } = permittedPowers;
  const { keyword, issuerBoardId, brandBoardId } = options;
  if (!keyword || !issuerBoardId || !brandBoardId) {
    throw Error('options { keyword, issuerBoardId, brandBoardId } required');
  }

  const board = await E(vatBoard).getBoard();
  const issuer = await E(board).getValue(issuerBoardId);
  const brand = await E(board).getValue(brandBoardId);

  await Promise.all([
    E(E(agoricNamesAdmin).lookupAdmin('issuer')).update(keyword, issuer),
    E(E(agoricNamesAdmin).lookupAdmin('brand')).update(keyword, brand),
  ]);
  console.log(`register-ibc-asset-name: agoricNames.issuer/brand.${keyword} now resolvable by name`);
};
harden(registerIbcAssetName);

export const getManifestForRegisterIbcAssetName = (_powers, options) =>
  harden({
    manifest: {
      [registerIbcAssetName.name]: {
        consume: { agoricNamesAdmin: true },
        namedVat: { consume: { board: 'board' } },
      },
    },
    options,
  });
