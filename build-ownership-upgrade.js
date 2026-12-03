/**
 * ADR 0074 §20 (#90) — proposal builder for the ownership-registry UPGRADE core-eval. `agoric run
 * build-ownership-upgrade.js` emits the upgrade script + permit + the (same) contract bundle ref, which the
 * upgrade proposal passes to `E(adminFacet).upgradeContract`. Paired with upgrade-ownership-proposal.js.
 */
import { makeHelpers } from '@agoric/deploy-script-support';
import { getManifestForUpgrade } from '@agoric/vats/src/proposals/upgrade-ownership-proposal.js';

/** @type {import('@agoric/deploy-script-support/src/externalTypes.js').CoreEvalBuilder} */
export const defaultProposalBuilder = async ({ publishRef, install }) =>
  harden({
    sourceSpec: '@agoric/vats/src/proposals/upgrade-ownership-proposal.js',
    getManifestCall: [
      getManifestForUpgrade.name,
      {
        ownershipRef: publishRef(install('@agoric/zoe/src/contracts/e-spike/ownership-registry-contract.js')),
      },
    ],
  });

export default async (homeP, endowments) => {
  const { writeCoreEval } = await makeHelpers(homeP, endowments);
  await writeCoreEval('upgrade-ownership', defaultProposalBuilder);
};
