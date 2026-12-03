// @ts-check
/**
 * Core-eval proposal: start the grant-payment contract and PUBLISH its instance to agoricNames (so the smart
 * wallet can target it by name). Paired with build-grant-payment-start.js. Standalone â€” no demo listing, no
 * lending bind; the split is supplied per-offer by the worker (ADR 0036 offer-safe priced-cap rail).
 */
import { E } from '@endo/far';

export const startGrantPayment = async (permittedPowers) => {
  const {
    consume: { agoricNames, agoricNamesAdmin, namesByAddress, zoe },
    instance: {
      // @ts-expect-error dynamic extension to the promise space
      produce: { grantPayment: produceInstance },
    },
  } = permittedPowers;

  const istIssuer = await E(agoricNames).lookup('issuer', 'IST');
  const installation = await E(agoricNames).lookup('installation', 'grantPayment');
  let monetaryPolicy;
  try {
    const mpInst = await E(agoricNames).lookup('instance', 'monetaryPolicy');
    monetaryPolicy = await E(zoe).getPublicFacet(mpInst);
  } catch {
    monetaryPolicy = undefined;
  }

  const { instance } = await E(zoe).startInstance(
    installation,
    harden({ Price: istIssuer }),
    harden({}),
    harden({ namesByAddress, ...(monetaryPolicy ? { monetaryPolicy } : {}) }),
  );
  produceInstance.reset();
  produceInstance.resolve(instance);

  // Register in agoricNames.instance so a smart wallet can target it by name.
  // NB: no explicit agoricNamesAdmin.lookupAdmin('instance').update() — the `instance: {produce}`
  // permit already registers this; a redundant second update() silently kills the rest of this
  // behavior on this chain (found live 2026-11-30).
  void agoricNamesAdmin;
  console.log('grantPayment started + published');
};
harden(startGrantPayment);

export const getManifestForGrantPayment = ({ restoreRef }, options) =>
  harden({
    manifest: {
      [startGrantPayment.name]: {
        consume: { agoricNames: true, agoricNamesAdmin: true, namesByAddress: true, zoe: true },
        instance: { produce: { grantPayment: true } },
      },
    },
    installations: { grantPayment: restoreRef(options.grantPaymentRef) },
    options,
  });
