/**
 * Proposal builder for the generate-escrow core-eval (#266).
 *   Usage:  MOIMOI_PROTOCOL_ADDRESS=agoric1… MOIMOI_SETTLER_PUB=<b64url ed25519 pub> \
 *             agoric run build-generate-escrow-start.js
 * Emits: the contract bundle, the core-eval script, and the permit — for install-bundle + submit against chain.
 *
 * Both options are read from the environment rather than hardcoded because they differ per chain: the VPS chain
 * and the WSL dev chain have separate genesis, separate protocol wallets, and (if the dev seed differs) separate
 * settler keys. Baking either one into the file is how a deploy ends up silently paying the wrong address.
 */
import { makeHelpers } from '@agoric/deploy-script-support';
// the proposal lives inside @agoric/vats so its @endo/far import resolves at bundle time
import { getManifestForGenerateEscrow } from '@agoric/vats/src/proposals/start-generate-escrow-proposal.js';

const protocolAddress = process.env.MOIMOI_PROTOCOL_ADDRESS;
const settlerPub = process.env.MOIMOI_SETTLER_PUB;

/** @type {import('@agoric/deploy-script-support/src/externalTypes.js').CoreEvalBuilder} */
export const defaultProposalBuilder = async ({ publishRef, install }) => {
  if (!protocolAddress) throw Error('MOIMOI_PROTOCOL_ADDRESS required — the fixed address settlements pay');
  if (!settlerPub) throw Error('MOIMOI_SETTLER_PUB required — the key allowed to authorize a settle');
  return harden({
    sourceSpec: '@agoric/vats/src/proposals/start-generate-escrow-proposal.js',
    getManifestCall: [
      getManifestForGenerateEscrow.name,
      {
        generateEscrowRef: publishRef(install('@agoric/zoe/src/contracts/generate-escrow.js')),
        protocolAddress,
        settlerPub,
      },
    ],
  });
};

export default async (homeP, endowments) => {
  const { writeCoreEval } = await makeHelpers(homeP, endowments);
  await writeCoreEval('start-generate-escrow', defaultProposalBuilder);
};
