/**
 * Proposal builder for the combined lending-registry core-eval.  Usage: agoric run build-lending-start.js
 * Emits the contract bundle (lending-contract.js, which imports loan-registry.js + post-registry.js +
 * tweetnacl.js), the core-eval script, and the permit.
 */
import { makeHelpers } from '@agoric/deploy-script-support';
// the proposal lives inside @agoric/vats so its @endo/far import resolves at bundle time
import { getManifestForLending } from '@agoric/vats/src/proposals/start-lending-proposal.js';

/** @type {import('@agoric/deploy-script-support/src/externalTypes.js').CoreEvalBuilder} */
export const defaultProposalBuilder = async ({ publishRef, install }) =>
  harden({
    sourceSpec: '@agoric/vats/src/proposals/start-lending-proposal.js',
    getManifestCall: [
      getManifestForLending.name,
      {
        lendingRef: publishRef(install('@agoric/zoe/src/contracts/f-spike/lending-contract.js')),
      },
    ],
  });

export default async (homeP, endowments) => {
  const { writeCoreEval } = await makeHelpers(homeP, endowments);
  await writeCoreEval('start-lending', defaultProposalBuilder);
};
