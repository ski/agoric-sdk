/* global E */
/**
 * Core-eval proposal: start the attention-pool contract (ADR 0170, #593) and PUBLISH its instance to
 * agoricNames, so the relay can resolve it by name (`instanceBoardId('attentionPool')`) rather than
 * depending on a hand-maintained env fallback.
 *
 * ⚠ TWO THINGS v1 GOT WRONG, FIXED HERE (#598 post-mortem → #599):
 *
 *  1. **`settlerPub` is fixed at deploy, and settle is signature-gated.** v1 put settle on a `creatorFacet`,
 *     which this core-eval would resolve into the promise space where NOTHING ONLINE HOLDS IT — deposits
 *     could accumulate and never be paid out. Now the contract verifies an Ed25519 signature by this key
 *     over each specific batch. Rotating the key is a re-deploy, deliberately: the key that can move
 *     creators' money should not be changeable by anything less than a governance proposal. This is not an
 *     ACL — no identity is looked up to answer "may X settle?"; a SIGNATURE over the specific intent is
 *     verified in-vat, and whoever broadcasts it merely sponsors gas.
 *
 *  2. **`instance: { produce: { attentionPool } }` in the permit is what registers it in agoricNames.** v1
 *     used a plain `produce: { attentionPoolKit }`, which only lands in the promise space — so
 *     `/name/instance/attentionPool` returned `boardId: null` (the same reason `adPool` and `ubiPool` are
 *     both unresolvable on this chain today). Do NOT add an explicit
 *     `agoricNamesAdmin.lookupAdmin('instance').update()`: the permit already registers it, and a redundant
 *     second update silently kills the rest of this behavior (found live 2026-11-30, per generate-escrow).
 */
const BUNDLE_ID = '__BUNDLE_ID__';
const SETTLER_PUB = '__SETTLER_PUB__';

const run = async (powers) => {
  const {
    consume: { zoe, agoricNames, agoricNamesAdmin, board, chainStorage, namesByAddress },
    instance: {
      produce: { attentionPool: produceInstance },
    },
  } = powers;

  if (!SETTLER_PUB || SETTLER_PUB.startsWith('__')) {
    throw Error('settlerPub not substituted — refusing to start a pool nothing can settle');
  }

  const istIssuer = await E(agoricNames).lookup('issuer', 'IST');
  const istBrand = await E(agoricNames).lookup('brand', 'IST');
  const installation = await E(zoe).installBundleID(BUNDLE_ID);

  const rootNode = await E(chainStorage).makeChildNode('moimoiAttentionPool');
  const metaNode = await E(chainStorage).makeChildNode('moimoiAttentionPoolMeta');

  const { instance } = await E(zoe).startInstance(
    installation,
    { Asset: istIssuer },
    undefined,
    { storageNode: rootNode, namesByAddress, settlerPub: SETTLER_PUB },
  );

  produceInstance.reset();
  produceInstance.resolve(instance);
  void agoricNamesAdmin; // see header note 2 — the permit registers it; an explicit update() breaks this

  const instanceBoardId = await E(board).getId(instance);
  const brandBoardId = await E(board).getId(istBrand);
  await E(metaNode).setValue(
    JSON.stringify({ instanceBoardId, brandBoardId, asset: 'IST', settlerPub: SETTLER_PUB }),
  );
  console.log('attentionPool started + published to agoricNames;', instanceBoardId);
};

run;
