/**
 * Proposal builder for the feedAuction contract core-eval (ADR 0074 §17/§20, #100). Usage: agoric run
 * build-feedauction-start.js. Emits the contract bundle (feed-auction.js → feed-auction-core.js + tweetnacl.js),
 * the core-eval script, and the permit. Mirrors build-feedmarket-start.js. NOTE: `agoric run` emits TWO bundles
 * (proposal + contract) — install BOTH before submitting the core-eval (see RUNBOOK's feedMarket trap).
 */
import { makeHelpers } from '@agoric/deploy-script-support';
import { getManifestForFeedAuction } from '@agoric/vats/src/proposals/start-feedauction-proposal.js';

/** @type {import('@agoric/deploy-script-support/src/externalTypes.js').CoreEvalBuilder} */
export const defaultProposalBuilder = async ({ publishRef, install }) =>
  harden({
    sourceSpec: '@agoric/vats/src/proposals/start-feedauction-proposal.js',
    getManifestCall: [
      getManifestForFeedAuction.name,
      {
        feedAuctionRef: publishRef(install('@agoric/zoe/src/contracts/i-spike/feed-auction.js')),
      },
    ],
  });

export default async (homeP, endowments) => {
  const { writeCoreEval } = await makeHelpers(homeP, endowments);
  await writeCoreEval('start-feedauction', defaultProposalBuilder);
};
