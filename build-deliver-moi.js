/**
 * Proposal builder for delivering minted MOI out of the held purse (issue #241). Run AFTER `suggestIssuer`
 * has been called for `destAddress` on MOI's issuer (published.moimoiMoi.issuerBoardId). Edit the options
 * below per delivery -- this is meant to be re-run for different amounts/destinations over time, not a
 * one-shot like mint-moi itself.
 */
import { makeHelpers } from '@agoric/deploy-script-support';
import { getManifestForDeliverMoi } from '@agoric/vats/src/proposals/deliver-moi-proposal.js';

/** @type {import('@agoric/deploy-script-support/src/externalTypes.js').CoreEvalBuilder} */
export const defaultProposalBuilder = async (_powers, opts = {}) =>
  harden({
    sourceSpec: '@agoric/vats/src/proposals/deliver-moi-proposal.js',
    getManifestCall: [getManifestForDeliverMoi.name, opts.options ?? opts],
  });

export default async (homeP, endowments) => {
  const { writeCoreEval } = await makeHelpers(homeP, endowments);
  await writeCoreEval('deliver-moi', (powers) => defaultProposalBuilder(powers, {
    options: {
      amount: '21000000000', // 21,000 MOI -- issue #255's AMM pool-seed slice (NOT the full 21,000,000 supply)
      destAddress: 'agoric1pae5p7p5avrmh34d54mll4d3wuhwj7drv4nv0r', // bootstrap -- this genesis's key
    },
  }));
};
