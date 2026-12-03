/**
 * Proposal builder for the ammPool contract core-eval (ADR 0106). Usage: agoric run build-amm-start.js.
 * Emits the contract bundle (amm-pool.js, which imports amm-pool-core.js -> amm-math.js), the core-eval
 * script, and the permit. Mirrors build-feedmarket-start.js.
 */
import { makeHelpers } from '@agoric/deploy-script-support';
// the proposal lives inside @agoric/vats so its @endo/far import resolves at bundle time
import { getManifestForAmmPool } from '@agoric/vats/src/proposals/start-amm-proposal.js';

/** @type {import('@agoric/deploy-script-support/src/externalTypes.js').CoreEvalBuilder} */
export const defaultProposalBuilder = async ({ publishRef, install }) =>
  harden({
    sourceSpec: '@agoric/vats/src/proposals/start-amm-proposal.js',
    getManifestCall: [
      getManifestForAmmPool.name,
      {
        ammPoolRef: publishRef(install('@agoric/zoe/src/contracts/i-spike/amm-pool.js')),
      },
    ],
  });

export default async (homeP, endowments) => {
  const { writeCoreEval } = await makeHelpers(homeP, endowments);
  await writeCoreEval('start-amm', defaultProposalBuilder);
};
