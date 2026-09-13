/**
 * Proposal builder for the creatorMarket factory core-eval.  Usage: agoric run build-creatormarket-start.js
 * Emits the contract bundle (creator-market.js, which imports curve-math.js + cap-verify.js + tweetnacl.js),
 * the core-eval script, and the permit. Mirrors build-lending-start.js.
 */
import { makeHelpers } from '@agoric/deploy-script-support';
// the proposal lives inside @agoric/vats so its @endo/far import resolves at bundle time
import { getManifestForCreatorMarket } from '@agoric/vats/src/proposals/start-creatormarket-proposal.js';

/** @type {import('@agoric/deploy-script-support/src/externalTypes.js').CoreEvalBuilder} */
export const defaultProposalBuilder = async ({ publishRef, install }) =>
  harden({
    sourceSpec: '@agoric/vats/src/proposals/start-creatormarket-proposal.js',
    getManifestCall: [
      getManifestForCreatorMarket.name,
      {
        creatorMarketRef: publishRef(install('@agoric/zoe/src/contracts/i-spike/creator-market.js')),
      },
    ],
  });

export default async (homeP, endowments) => {
  const { writeCoreEval } = await makeHelpers(homeP, endowments);
  await writeCoreEval('start-creatormarket', defaultProposalBuilder);
};
