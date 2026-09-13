/**
 * Proposal builder for the editionMarket factory core-eval (ADR 0031). Usage: agoric run build-editionmarket-start.js
 * Emits the contract bundle (edition-market.js, which imports curve-math.js + cap-verify.js + tweetnacl.js), the
 * core-eval script, and the permit. Mirrors build-creatormarket-start.js.
 */
import { makeHelpers } from '@agoric/deploy-script-support';
// the proposal lives inside @agoric/vats so its @endo/far import resolves at bundle time
import { getManifestForEditionMarket } from '@agoric/vats/src/proposals/start-editionmarket-proposal.js';

/** @type {import('@agoric/deploy-script-support/src/externalTypes.js').CoreEvalBuilder} */
export const defaultProposalBuilder = async ({ publishRef, install }) =>
  harden({
    sourceSpec: '@agoric/vats/src/proposals/start-editionmarket-proposal.js',
    getManifestCall: [
      getManifestForEditionMarket.name,
      {
        editionMarketRef: publishRef(install('@agoric/zoe/src/contracts/i-spike/edition-market.js')),
      },
    ],
  });

export default async (homeP, endowments) => {
  const { writeCoreEval } = await makeHelpers(homeP, endowments);
  await writeCoreEval('start-editionmarket', defaultProposalBuilder);
};
