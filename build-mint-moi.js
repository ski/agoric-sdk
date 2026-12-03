/**
 * Proposal builder for the one-shot MOI mint (issue #241). No contract bundle to install (plain ERTP, no
 * Zoe) -- only the proposal script itself needs bundling. Paired with build-deliver-moi.js for the follow-up
 * delivery step.
 */
import { makeHelpers } from '@agoric/deploy-script-support';
import { getManifestForMintMoi } from '@agoric/vats/src/proposals/mint-moi-proposal.js';

/** @type {import('@agoric/deploy-script-support/src/externalTypes.js').CoreEvalBuilder} */
export const defaultProposalBuilder = async (_powers, opts = {}) =>
  harden({
    sourceSpec: '@agoric/vats/src/proposals/mint-moi-proposal.js',
    getManifestCall: [getManifestForMintMoi.name, opts.options ?? opts],
  });

export default async (homeP, endowments) => {
  const { writeCoreEval } = await makeHelpers(homeP, endowments);
  await writeCoreEval('mint-moi', (powers) => defaultProposalBuilder(powers, {
    options: {
      totalSupply: '21000000000000', // 21,000,000 MOI @ 6 decimals -- issue #255's one-token re-calibration
    },
  }));
};
