// @ts-check
/**
 * Core-eval proposal: start the ADR 0155 monetary-policy contract, wire `chainTimerService` + `storageNode`
 * (`published.monetaryPolicy`), and publish its instance to `agoricNames.instance`.
 */
import { E } from '@endo/far';

export const startMonetaryPolicy = async (permittedPowers) => {
  const {
    consume: { agoricNames, agoricNamesAdmin, chainStorage, chainTimerService, feeMintAccess, zoe },
    instance: {
      // @ts-expect-error dynamic extension to the promise space
      produce: { monetaryPolicy: produceInstance },
    },
  } = permittedPowers;

  const istIssuer = await E(agoricNames).lookup('issuer', 'IST');
  const installation = await E(agoricNames).lookup('installation', 'monetaryPolicy');
  const resolvedFeeMintAccess = feeMintAccess ? await feeMintAccess : undefined;
  const resolvedTimer = chainTimerService ? await chainTimerService : undefined;
  const storageNode = chainStorage
    ? await E(chainStorage).makeChildNode('monetaryPolicy')
    : undefined;
  const mandateStorageNode = chainStorage
    ? await E(chainStorage).makeChildNode('monetaryMandate')
    : undefined;

  const { instance } = await E(zoe).startInstance(
    installation,
    harden({ IST: istIssuer }),
    harden({}),
    harden({
      chainId: 'agoriclocal',
      safeDefaultBurnBp: 250,
      ...(resolvedTimer ? { chainTimerService: resolvedTimer } : {}),
      ...(resolvedFeeMintAccess ? { feeMintAccess: resolvedFeeMintAccess } : {}),
      ...(storageNode ? { storageNode } : {}),
      ...(mandateStorageNode ? { mandateStorageNode } : {}),
    }),
  );
  produceInstance.reset();
  produceInstance.resolve(instance);

  // NB: no explicit agoricNamesAdmin.lookupAdmin('instance').update() — the `instance: {produce}`

  // permit already registers this; a redundant second update() silently kills the rest of this

  // behavior on this chain (found live 2026-11-30).

  void agoricNamesAdmin;
  console.log('monetaryPolicy started + published');
};
harden(startMonetaryPolicy);

export const getManifestForMonetaryPolicy = ({ restoreRef }, options) =>
  harden({
    manifest: {
      [startMonetaryPolicy.name]: {
        consume: {
          agoricNames: true,
          agoricNamesAdmin: true,
          chainStorage: true,
          chainTimerService: true,
          feeMintAccess: true,
          zoe: true,
        },
        instance: { produce: { monetaryPolicy: true } },
      },
    },
    installations: { monetaryPolicy: restoreRef(options.monetaryPolicyRef) },
    options,
  });
