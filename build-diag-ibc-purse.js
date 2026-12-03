/**
 * Proposal builder for diag-ibc-purse-proposal.js (issue #252/#254 diagnostic).
 */
import { makeHelpers } from '@agoric/deploy-script-support';
import { getManifestForDiagIbcPurse } from '@agoric/vats/src/proposals/diag-ibc-purse-proposal.js';

/** @type {import('@agoric/deploy-script-support/src/externalTypes.js').CoreEvalBuilder} */
export const defaultProposalBuilder = async (_powers, opts = {}) =>
  harden({
    sourceSpec: '@agoric/vats/src/proposals/diag-ibc-purse-proposal.js',
    getManifestCall: [getManifestForDiagIbcPurse.name, opts.options ?? opts],
  });

export default async (homeP, endowments) => {
  const { writeCoreEval } = await makeHelpers(homeP, endowments);
  await writeCoreEval('diag-ibc-purse', (powers) =>
    defaultProposalBuilder(powers, {
      options: {
        address: 'agoric1peuslhslj5jz9fx7r0urt9xgnqlk2q8x96kn7k',
        brandBoardId: 'board03687',
      },
    }),
  );
};
