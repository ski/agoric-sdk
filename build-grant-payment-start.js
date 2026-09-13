/**
 * Proposal builder for the grant-payment core-eval.  Usage:  agoric run build-grant-payment-start.js
 * Emits: the contract bundle, the core-eval script, and the permit — for install-bundle + submit against chain.
 */
import { makeHelpers } from '@agoric/deploy-script-support';
// the proposal lives inside @agoric/vats so its @endo/far import resolves at bundle time
import { getManifestForGrantPayment } from '@agoric/vats/src/proposals/start-grant-payment-proposal.js';

/** @type {import('@agoric/deploy-script-support/src/externalTypes.js').CoreEvalBuilder} */
export const defaultProposalBuilder = async ({ publishRef, install }) =>
  harden({
    sourceSpec: '@agoric/vats/src/proposals/start-grant-payment-proposal.js',
    getManifestCall: [
      getManifestForGrantPayment.name,
      {
        grantPaymentRef: publishRef(install('@agoric/zoe/src/contracts/grant-payment.js')),
      },
    ],
  });

export default async (homeP, endowments) => {
  const { writeCoreEval } = await makeHelpers(homeP, endowments);
  await writeCoreEval('start-grant-payment', defaultProposalBuilder);
};
