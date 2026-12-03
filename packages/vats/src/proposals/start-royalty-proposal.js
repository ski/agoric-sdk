// @ts-check
/**
 * Core-eval proposal: start the royalty-market contract, PUBLISH its instance to agoricNames (so wallets
 * can find it), and list a demo post. Paired with build-royalty-start.js.
 */
import { E } from '@endo/far';

export const startRoyaltyMarket = async (permittedPowers, config) => {
  const {
    consume: { agoricNames, agoricNamesAdmin, namesByAddress, zoe },
    instance: {
      // @ts-expect-error dynamic extension to the promise space
      produce: { royaltyMarket: produceInstance },
    },
  } = permittedPowers;
  const { feeBP = 250, protocolAddress, demoPostId, demoPrice, demoCreatorAddress } = config.options;

  const istIssuer = await E(agoricNames).lookup('issuer', 'IST');
  const installation = await E(agoricNames).lookup('installation', 'royaltyMarket');

  // Bind the lending registry's publicFacet so the royalty payout can redirect a liened post's owner-cut to the
  // lender IN-VAT (ADR 0013/0014 private-lien — no public lien needed). Optional: if lending isn't deployed,
  // royaltyMarket runs without redirects.
  const lendingInstance = await E(agoricNames).lookup('instance', 'lendingRegistry').catch(() => null);
  const lending = lendingInstance ? await E(zoe).getPublicFacet(lendingInstance) : undefined;
  let monetaryPolicy;
  try {
    const mpInst = await E(agoricNames).lookup('instance', 'monetaryPolicy');
    monetaryPolicy = await E(zoe).getPublicFacet(mpInst);
  } catch { monetaryPolicy = undefined; }

  const { instance } = await E(zoe).startInstance(
    installation,
    harden({ Price: istIssuer }),
    harden({ feeBP: BigInt(feeBP), protocolAddress }),
    harden({ namesByAddress, lending, agoricNames, ...(monetaryPolicy ? { monetaryPolicy } : {}) }), // agoricNames → the buy can resolve creatorMarket to auto-route a recipient's royalty into their reserve (ADR 0031 §4 / 0011)
  );
  produceInstance.reset();
  produceInstance.resolve(instance);

  // Register in agoricNames.instance so a smart wallet can target it by name.
  // NB: no explicit agoricNamesAdmin.lookupAdmin('instance').update() � the `instance: {produce}`
  // permit already registers this; a redundant second update() silently kills the rest of this
  // behavior on this chain (found live 2026-11-30).
  void agoricNamesAdmin;
  // List a demo post so a buy can be driven end-to-end — N-way split: creator gets price−fee, protocol fee.
  if (demoPostId) {
    const pf = await E(zoe).getPublicFacet(instance);
    const price = BigInt(demoPrice);
    const fee = (price * BigInt(feeBP)) / 10000n;
    const recipients = [
      { address: demoCreatorAddress, value: price - fee },
      { address: protocolAddress, value: fee },
    ];
    await E(pf).list(demoPostId, price, recipients);
    console.log('royaltyMarket listed', demoPostId, 'price', demoPrice, 'recipients', recipients.length);
  }
  console.log('royaltyMarket started + published; protocol', protocolAddress);
};
harden(startRoyaltyMarket);

export const getManifestForRoyalty = ({ restoreRef }, options) =>
  harden({
    manifest: {
      [startRoyaltyMarket.name]: {
        consume: { agoricNames: true, agoricNamesAdmin: true, namesByAddress: true, zoe: true },
        instance: { produce: { royaltyMarket: true } },
      },
    },
    installations: { royaltyMarket: restoreRef(options.royaltyRef) },
    options,
  });
