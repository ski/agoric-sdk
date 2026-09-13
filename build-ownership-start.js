/**
 * Proposal builder for the ownership-registry core-eval.  Usage: agoric run build-ownership-start.js
 * Emits the contract bundle, the core-eval script, and the permit. The demo registration (a passkey-style
 * key + its off-chain signature, verified on-chain by the contract's bundled tweetnacl) is passed via
 * DEMO_REG so chain storage gets populated at deploy — proof the registry is live on consensus.
 */
import { makeHelpers } from '@agoric/deploy-script-support';
// the proposal lives inside @agoric/vats so its @endo/far import resolves at bundle time
import { getManifestForOwnership } from '@agoric/vats/src/proposals/start-ownership-proposal.js';

const DEMO = process.env.DEMO_REG ? JSON.parse(process.env.DEMO_REG) : null;

/** @type {import('@agoric/deploy-script-support/src/externalTypes.js').CoreEvalBuilder} */
export const defaultProposalBuilder = async ({ publishRef, install }) =>
  harden({
    sourceSpec: '@agoric/vats/src/proposals/start-ownership-proposal.js',
    getManifestCall: [
      getManifestForOwnership.name,
      {
        demo: DEMO,
        ownershipRef: publishRef(install('@agoric/zoe/src/contracts/e-spike/ownership-registry-contract.js')),
      },
    ],
  });

export default async (homeP, endowments) => {
  const { writeCoreEval } = await makeHelpers(homeP, endowments);
  await writeCoreEval('start-ownership', defaultProposalBuilder);
};
