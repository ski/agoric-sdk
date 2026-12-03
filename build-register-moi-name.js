/**
 * Proposal builder for issue #255 (one-token migration): register MOI's issuer/brand into agoricNames by
 * name, the same way IST/BLD already are. Reuses register-ibc-asset-name-proposal.js as-is (it's generic —
 * keyword + issuerBoardId + brandBoardId -- nothing IBC-specific about its logic) so every existing call site
 * that resolves 'IST' by name (src/api.ts, chain-relay.mjs) can just swap the string to 'MOI', instead of
 * needing MOI's own bespoke resolveMoiIssuerBoardId() everywhere. This is a deliberate reversal of ADR 0108's
 * original "never agoricNames-registered" choice -- that was correct when MOI had zero ongoing mint authority
 * AND was meant to stay off the standard registry to avoid looking like a general-purpose asset; now that MOI
 * is the one user-facing currency by design (#255), being resolvable the standard way is the right shape.
 */
import { makeHelpers } from '@agoric/deploy-script-support';
import { getManifestForRegisterIbcAssetName } from '@agoric/vats/src/proposals/register-ibc-asset-name-proposal.js';

/** @type {import('@agoric/deploy-script-support/src/externalTypes.js').CoreEvalBuilder} */
export const defaultProposalBuilder = async (_powers, opts = {}) =>
  harden({
    sourceSpec: '@agoric/vats/src/proposals/register-ibc-asset-name-proposal.js',
    getManifestCall: [getManifestForRegisterIbcAssetName.name, opts.options ?? opts],
  });

export default async (homeP, endowments) => {
  const { writeCoreEval } = await makeHelpers(homeP, endowments);
  await writeCoreEval('register-moi-name', (powers) =>
    defaultProposalBuilder(powers, {
      options: {
        keyword: 'MOI',
        issuerBoardId: 'board02568',
        brandBoardId: 'board05970',
      },
    }),
  );
};
