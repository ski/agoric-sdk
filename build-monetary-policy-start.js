/**
 * Proposal builder for the monetary-policy core-eval. Usage: agoric run build-monetary-policy-start.js
 * Emits: the contract bundle, the core-eval script, and the permit — for install-bundle + submit against chain.
 */
import { makeHelpers } from '@agoric/deploy-script-support';
import { getManifestForMonetaryPolicy } from '@agoric/vats/src/proposals/start-monetary-policy-proposal.js';

/** @type {import('@agoric/deploy-script-support/src/externalTypes.js').CoreEvalBuilder} */
export const defaultProposalBuilder = async ({ publishRef, install }) =>
  harden({
    sourceSpec: '@agoric/vats/src/proposals/start-monetary-policy-proposal.js',
    getManifestCall: [
      getManifestForMonetaryPolicy.name,
      {
        monetaryPolicyRef: publishRef(install('@agoric/zoe/src/contracts/monetary-policy.js')),
      },
    ],
  });

export default async (homeP, endowments) => {
  const { writeCoreEval } = await makeHelpers(homeP, endowments);
  await writeCoreEval('start-monetary-policy', defaultProposalBuilder);
};
