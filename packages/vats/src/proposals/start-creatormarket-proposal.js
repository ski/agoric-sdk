// @ts-check
/**
 * Core-eval proposal: start the creatorMarket FACTORY (ADR 0032/0034) on the live chain. One Zoe instance manages
 * all per-creator investment markets as internal state (like lendingRegistry). Binds the chain IST issuer (so
 * invest/redeem/routeIncome/tender move value offer-safely inside Zoe) + namesByAddress (creator/lineage payouts)
 * + chainStorage (published.moimoiMarket.markets.<id> projections the worker reads). Publishes to agoricNames.
 * Paired with build-creatormarket-start.js.
 */
import { E } from '@endo/far';

export const startCreatorMarket = async (permittedPowers, config) => {
  const {
    consume: { agoricNames, agoricNamesAdmin, chainStorage, chainTimerService, namesByAddress, zoe },
    instance: {
      // @ts-expect-error dynamic extension to the promise space
      produce: { creatorMarket: produceInstance },
    },
  } = permittedPowers;
  void config;

  const installation = await E(agoricNames).lookup('installation', 'creatorMarket');
  const storageNode = await E(chainStorage).makeChildNode('moimoiMarket');
  const istIssuer = await E(agoricNames).lookup('issuer', 'IST');

  const { instance } = await E(zoe).startInstance(
    installation,
    harden({ Capital: istIssuer }), // the markets' IST — invest/redeem/income move offer-safely INSIDE Zoe
    harden({}),
    harden({ namesByAddress, storageNode, timerService: chainTimerService }), // timerService → ADR 0032 §F soft-lock expiry
  );
  produceInstance.reset();
  produceInstance.resolve(instance);
  await E(E(agoricNamesAdmin).lookupAdmin('instance')).update('creatorMarket', instance);
  console.log('creatorMarket started + published to agoricNames.instance (the investment-market factory)');
};
harden(startCreatorMarket);

export const getManifestForCreatorMarket = ({ restoreRef }, options) =>
  harden({
    manifest: {
      [startCreatorMarket.name]: {
        consume: { agoricNames: true, agoricNamesAdmin: true, chainStorage: true, chainTimerService: true, namesByAddress: true, zoe: true },
        instance: { produce: { creatorMarket: true } },
      },
    },
    installations: { creatorMarket: restoreRef(options.creatorMarketRef) },
    options,
  });
