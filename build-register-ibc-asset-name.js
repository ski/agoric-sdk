/**
 * Proposal builder for register-ibc-asset-name-proposal.js (issue #252 follow-up).
 */
import { makeHelpers } from '@agoric/deploy-script-support';
import { getManifestForRegisterIbcAssetName } from '@agoric/vats/src/proposals/register-ibc-asset-name-proposal.js';

/** @type {import('@agoric/deploy-script-support/src/externalTypes.js').CoreEvalBuilder} */
export const defaultProposalBuilder = async (_powers, opts = {}) =>
  harden({
    sourceSpec: '@agoric/vats/src/proposals/register-ibc-asset-name-proposal.js',
    getManifestCall: [getManifestForRegisterIbcAssetName.name, opts.options ?? opts],
  });

export default async (homeP, endowments) => {
  const { writeCoreEval } = await makeHelpers(homeP, endowments);
  await writeCoreEval('register-ibc-asset-name', (powers) =>
    defaultProposalBuilder(powers, {
      options: {
        keyword: 'OSMO',
        issuerBoardId: 'board046100',
        brandBoardId: 'board003101',
      },
    }),
  );
};
