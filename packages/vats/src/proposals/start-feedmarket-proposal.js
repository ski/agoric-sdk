// @ts-check
/**
 * Core-eval proposal: start the feedMarket contract (ADR 0074 §20, #91) on the live chain — the TRADING venue
 * for market-wrapped feeds. One Zoe instance manages all wrapped feeds as internal state (the editionMarket /
 * lendingRegistry shape). Binds the chain IST issuer (buys give Capital, sells want Proceeds — value moves
 * offer-safely inside Zoe) + namesByAddress (creator/lineage payouts) + chainStorage
 * (published.moimoiFeedMarket.feeds.<id> projections + the single settlement node at unwrap, the worker reads
 * both). No new issuer — positions are a NAT ledger inside the contract, not an ERTP asset. Paired with
 * build-feedmarket-start.js.
 */
import { E } from '@endo/far';

export const startFeedMarket = async (permittedPowers, config) => {
  const {
    consume: { agoricNames, agoricNamesAdmin, chainStorage, namesByAddress, zoe },
    instance: {
      // @ts-expect-error dynamic extension to the promise space
      produce: { feedMarket: produceInstance },
    },
  } = permittedPowers;
  void config;

  const installation = await E(agoricNames).lookup('installation', 'feedMarket');
  const storageNode = await E(chainStorage).makeChildNode('moimoiFeedMarket');
  const istIssuer = await E(agoricNames).lookup('issuer', 'IST');

  const { instance } = await E(zoe).startInstance(
    installation,
    harden({ Capital: istIssuer }), // buys give Capital; sells want Proceeds — both move offer-safely inside Zoe
    harden({}),
    harden({ namesByAddress, storageNode }),
  );
  produceInstance.reset();
  produceInstance.resolve(instance);
  // NB: no explicit agoricNamesAdmin.lookupAdmin('instance').update() � the `instance: {produce}`
  // permit already registers this; a redundant second update() silently kills the rest of this
  // behavior on this chain (found live 2026-11-30).
  void agoricNamesAdmin;
  console.log('feedMarket started + published to agoricNames.instance');
};
harden(startFeedMarket);

export const getManifestForFeedMarket = ({ restoreRef }, options) =>
  harden({
    manifest: {
      [startFeedMarket.name]: {
        consume: { agoricNames: true, agoricNamesAdmin: true, chainStorage: true, namesByAddress: true, zoe: true },
        instance: { produce: { feedMarket: true } },
      },
    },
    installations: { feedMarket: restoreRef(options.feedMarketRef) },
    options,
  });
