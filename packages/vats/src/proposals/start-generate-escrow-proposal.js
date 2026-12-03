// @ts-check
/**
 * Core-eval proposal: start the generate-escrow contract (#266) and PUBLISH its instance to agoricNames (so a
 * smart wallet can target it by name). Paired with build-generate-escrow-start.js.
 *
 * TWO VALUES ARE FIXED HERE, AT DEPLOY TIME, ON PURPOSE:
 *   - `protocolAddress` — the ONLY address a settlement can ever pay. Passing it per-offer would mean a leaked
 *     settler key could redirect every escrow to itself; fixed here, the worst it can do is charge a real job
 *     early, which is bounded griefing rather than theft.
 *   - `settlerPub` — the Ed25519 public key whose signature authorizes a settle (the platform agent key the
 *     worker holds, PLATFORM_AGENT_SEED). Rotating it is a re-deploy, deliberately: the key that can charge
 *     people should not be changeable by anything less than a governance proposal.
 * Neither is an ACL: no address or identity is looked up to decide "may X settle?". The contract verifies a
 * SIGNATURE over the specific intent, and pays a destination it was born with.
 */
import { E } from '@endo/far';

export const startGenerateEscrow = async (permittedPowers, config) => {
  const {
    consume: { agoricNames, agoricNamesAdmin, chainStorage, namesByAddress, zoe },
    instance: {
      // @ts-expect-error dynamic extension to the promise space
      produce: { generateEscrow: produceInstance },
    },
  } = permittedPowers;

  const { protocolAddress, settlerPub } = config?.options ?? {};
  if (!protocolAddress) throw Error('protocolAddress option required');
  if (!settlerPub) throw Error('settlerPub option required');

  const istIssuer = await E(agoricNames).lookup('issuer', 'IST');
  const installation = await E(agoricNames).lookup('installation', 'generateEscrow');
  // the projection the worker + the payer read: published.moimoiGenerate.jobs.<jobId>
  const storageNode = await E(chainStorage).makeChildNode('moimoiGenerate');

  const { instance } = await E(zoe).startInstance(
    installation,
    harden({ Price: istIssuer }),
    harden({}),
    harden({ namesByAddress, storageNode, protocolAddress, settlerPub }),
  );
  produceInstance.reset();
  produceInstance.resolve(instance);

  // NB: no explicit agoricNamesAdmin.lookupAdmin('instance').update() � the `instance: {produce}`

  // permit already registers this; a redundant second update() silently kills the rest of this

  // behavior on this chain (found live 2026-11-30).

  void agoricNamesAdmin;
  console.log('generateEscrow started + published; settles to', protocolAddress);
};
harden(startGenerateEscrow);

export const getManifestForGenerateEscrow = ({ restoreRef }, options) =>
  harden({
    manifest: {
      [startGenerateEscrow.name]: {
        consume: { agoricNames: true, agoricNamesAdmin: true, chainStorage: true, namesByAddress: true, zoe: true },
        instance: { produce: { generateEscrow: true } },
      },
    },
    installations: { generateEscrow: restoreRef(options.generateEscrowRef) },
    options,
  });
