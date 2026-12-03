// @ts-check
/**
 * Core-eval proposal: start the editionMarket FACTORY (ADR 0031) on the live chain. One Zoe instance manages all
 * per-post editions as internal state (like creatorMarket). Binds the chain IST issuer (mint/buyback/routeIncome
 * move value offer-safely inside Zoe) + namesByAddress (creator/lineage payouts) + chainStorage
 * (published.moimoiEdition.posts.<postId> projections the worker reads). Publishes the instance AND the new
 * Edition issuer/brand to agoricNames — the buyer's mint offer references the Edition brand in its `want`.
 * Paired with build-editionmarket-start.js.
 */
import { E } from '@endo/far';

export const startEditionMarket = async (permittedPowers, config) => {
  const {
    consume: { agoricNames, agoricNamesAdmin, chainStorage, namesByAddress, zoe },
    instance: {
      // @ts-expect-error dynamic extension to the promise space
      produce: { editionMarket: produceInstance },
    },
  } = permittedPowers;
  void config;

  const installation = await E(agoricNames).lookup('installation', 'editionMarket');
  const storageNode = await E(chainStorage).makeChildNode('moimoiEdition');
  const istIssuer = await E(agoricNames).lookup('issuer', 'IST');
  let monetaryPolicy;
  try {
    const mpInst = await E(agoricNames).lookup('instance', 'monetaryPolicy');
    monetaryPolicy = await E(zoe).getPublicFacet(mpInst);
  } catch { monetaryPolicy = undefined; }

  const { instance, publicFacet } = await E(zoe).startInstance(
    installation,
    harden({ Capital: istIssuer }), // mint/buyback/income move offer-safely INSIDE Zoe
    harden({}),
    harden({ namesByAddress, storageNode, agoricNames, ...(monetaryPolicy ? { monetaryPolicy } : {}) }), // agoricNames → the mint can resolve creatorMarket to auto-route the creator's cut into her reserve (ADR 0031 §4)
  );
  produceInstance.reset();
  produceInstance.resolve(instance);
  // NB: no explicit agoricNamesAdmin.lookupAdmin('instance').update() � the `instance: {produce}`
  // permit already registers this; a redundant second update() silently kills the rest of this
  // behavior on this chain (found live 2026-11-30).
  void agoricNamesAdmin;
  // publish the Edition issuer + brand so the worker/client can resolve the brand board id for the mint `want`.
  const editionIssuer = await E(publicFacet).editionIssuer();
  const editionBrand = await E(publicFacet).editionBrand();
  await E(E(agoricNamesAdmin).lookupAdmin('issuer')).update('Edition', editionIssuer);
  await E(E(agoricNamesAdmin).lookupAdmin('brand')).update('Edition', editionBrand);
  console.log('editionMarket started + published to agoricNames (instance + Edition issuer/brand)');
};
harden(startEditionMarket);

export const getManifestForEditionMarket = ({ restoreRef }, options) =>
  harden({
    manifest: {
      [startEditionMarket.name]: {
        consume: { agoricNames: true, agoricNamesAdmin: true, chainStorage: true, namesByAddress: true, zoe: true },
        instance: { produce: { editionMarket: true } },
      },
    },
    installations: { editionMarket: restoreRef(options.editionMarketRef) },
    options,
  });
