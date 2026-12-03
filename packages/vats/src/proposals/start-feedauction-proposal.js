// @ts-check
/**
 * Core-eval proposal: start the feedAuction contract (ADR 0074 §17/§20, #100) — the whole-title auction venue.
 * One Zoe instance manages all feed auctions as internal state. Binds the chain IST issuer (bids escrow +
 * seller/refund payouts move offer-safely inside Zoe) + namesByAddress (resolve bidder/seller payout addresses)
 * + chainStorage (published.moimoiFeedAuction projections + the settlement node) + the chain TIMER (bids close at
 * endsAt; settle checks now ≥ endsAt). No new issuer. Paired with build-feedauction-start.js.
 */
import { E } from '@endo/far';

export const startFeedAuction = async (permittedPowers, config) => {
  const {
    consume: { agoricNames, agoricNamesAdmin, chainStorage, chainTimerService, namesByAddress, zoe },
    instance: {
      // @ts-expect-error dynamic extension to the promise space
      produce: { feedAuction: produceInstance },
    },
  } = permittedPowers;
  void config;

  const installation = await E(agoricNames).lookup('installation', 'feedAuction');
  const storageNode = await E(chainStorage).makeChildNode('moimoiFeedAuction');
  const istIssuer = await E(agoricNames).lookup('issuer', 'IST');
  let monetaryPolicy;
  try {
    const mpInst = await E(agoricNames).lookup('instance', 'monetaryPolicy');
    monetaryPolicy = await E(zoe).getPublicFacet(mpInst);
  } catch { monetaryPolicy = undefined; }

  const { instance } = await E(zoe).startInstance(
    installation,
    harden({ Capital: istIssuer }), // bids give Capital; refunds/payouts move offer-safely inside Zoe
    harden({}),
    harden({ namesByAddress, storageNode, timerService: chainTimerService, ...(monetaryPolicy ? { monetaryPolicy } : {}) }),
  );
  produceInstance.reset();
  produceInstance.resolve(instance);
  // NB: no explicit agoricNamesAdmin.lookupAdmin('instance').update() � the `instance: {produce}`
  // permit already registers this; a redundant second update() silently kills the rest of this
  // behavior on this chain (found live 2026-11-30).
  void agoricNamesAdmin;
  console.log('feedAuction started + published to agoricNames.instance');
};
harden(startFeedAuction);

export const getManifestForFeedAuction = ({ restoreRef }, options) =>
  harden({
    manifest: {
      [startFeedAuction.name]: {
        consume: { agoricNames: true, agoricNamesAdmin: true, chainStorage: true, chainTimerService: true, namesByAddress: true, zoe: true },
        instance: { produce: { feedAuction: true } },
      },
    },
    installations: { feedAuction: restoreRef(options.feedAuctionRef) },
    options,
  });
