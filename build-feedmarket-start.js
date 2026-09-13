/**
 * Proposal builder for the feedMarket contract core-eval (ADR 0074 §20, #91). Usage: agoric run
 * build-feedmarket-start.js. Emits the contract bundle (feed-market.js, which imports feed-market-core.js →
 * curve-math.js + tweetnacl.js), the core-eval script, and the permit. Mirrors build-editionmarket-start.js.
 */
import { makeHelpers } from '@agoric/deploy-script-support';
// the proposal lives inside @agoric/vats so its @endo/far import resolves at bundle time
import { getManifestForFeedMarket } from '@agoric/vats/src/proposals/start-feedmarket-proposal.js';

/** @type {import('@agoric/deploy-script-support/src/externalTypes.js').CoreEvalBuilder} */
export const defaultProposalBuilder = async ({ publishRef, install }) =>
  harden({
    sourceSpec: '@agoric/vats/src/proposals/start-feedmarket-proposal.js',
    getManifestCall: [
      getManifestForFeedMarket.name,
      {
        feedMarketRef: publishRef(install('@agoric/zoe/src/contracts/i-spike/feed-market.js')),
      },
    ],
  });

export default async (homeP, endowments) => {
  const { writeCoreEval } = await makeHelpers(homeP, endowments);
  await writeCoreEval('start-feedmarket', defaultProposalBuilder);
};
