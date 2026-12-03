/**
 * Proposal builder for the royalty-market core-eval.  Usage:  agoric run build-royalty-start.js
 * Emits: the contract bundle, the core-eval script, and the permit — plus the install-bundle + submit
 * commands to run against the chain.
 */
import { makeHelpers } from '@agoric/deploy-script-support';
// the proposal lives inside @agoric/vats so its @endo/far import resolves at bundle time
import { getManifestForRoyalty } from '@agoric/vats/src/proposals/start-royalty-proposal.js';

/** Addresses must be provisioned accounts (have a depositFacet). Override via env. */
const PROTOCOL_ADDRESS = process.env.PROTOCOL_ADDRESS || 'agoric1275x9n0jhwwqc7nsluh4xrnyq2k6hsjwdzxx5p';
const CREATOR_ADDRESS = process.env.CREATOR_ADDRESS || PROTOCOL_ADDRESS;

/** @type {import('@agoric/deploy-script-support/src/externalTypes.js').CoreEvalBuilder} */
export const defaultProposalBuilder = async ({ publishRef, install }) =>
  harden({
    sourceSpec: '@agoric/vats/src/proposals/start-royalty-proposal.js',
    getManifestCall: [
      getManifestForRoyalty.name,
      {
        feeBP: 250,
        protocolAddress: PROTOCOL_ADDRESS,
        demoPostId: 'EF342',
        demoPrice: '100000000', // 100 IST
        demoCreatorAddress: CREATOR_ADDRESS,
        royaltyRef: publishRef(install('@agoric/zoe/src/contracts/royalty-market.js')),
      },
    ],
  });

export default async (homeP, endowments) => {
  const { writeCoreEval } = await makeHelpers(homeP, endowments);
  await writeCoreEval('start-royalty', defaultProposalBuilder);
};
