/**
 * Proposal builder for register-ibc-asset-proposal.js (issue #252). No contract bundle to install (plain
 * ERTP/vbank, no Zoe contract) -- only the proposal script itself needs bundling.
 */
import { makeHelpers } from '@agoric/deploy-script-support';
import { getManifestForRegisterIbcAsset } from '@agoric/vats/src/proposals/register-ibc-asset-proposal.js';

/** @type {import('@agoric/deploy-script-support/src/externalTypes.js').CoreEvalBuilder} */
export const defaultProposalBuilder = async (_powers, opts = {}) =>
  harden({
    sourceSpec: '@agoric/vats/src/proposals/register-ibc-asset-proposal.js',
    getManifestCall: [getManifestForRegisterIbcAsset.name, opts.options ?? opts],
  });

export default async (homeP, endowments) => {
  const { writeCoreEval } = await makeHelpers(homeP, endowments);
  await writeCoreEval('register-ibc-asset', (powers) =>
    defaultProposalBuilder(powers, {
      options: {
        denom: 'ibc/0471F1C4E7AFD3F07702BEF6DC365268D64570F7C1FDC98EA6098DD6DE59817B',
        keyword: 'OSMO',
        proposedName: 'Osmosis (real Osmosis testnet, IBC-bridged)',
      },
    }),
  );
};
