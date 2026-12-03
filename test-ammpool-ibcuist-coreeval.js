/* global E, harden */
/// <reference types="@agoric/vats/src/core/core-eval-env"/>
// Issue #254 verification (real onramp/offramp plan, Phase 1) — a direct Zoe-level test that the
// vbank.params.allowed_monitoring_accounts fix actually makes a bridged asset USABLE in Zoe, not just
// readable via getCurrentAmount(). Opens an IST:IBCUIST ammPool and deposits real value from bootstrap's own
// bank purses via a direct E(zoe).offer() call (bypassing the smart-wallet bridge entirely — this only proves
// the ERTP/Zoe layer works; the smart-wallet UI path is a separate, already-proven mechanism, ADR 0107).
const POOL_ID = 'IST:OSMO-test';
const IST_DEPOSIT = 10000000n; // 10 IST
const IBCUIST_DEPOSIT = 5000n; // real OSMO (uosmo), small test amount
const ADDR = 'agoric19ws9a3wtlchcme2cl4y33s4agsav0r8cw87ud2'; // hermes relayer's own address (holds the real OSMO)
const OTHER_ISSUER_NAME = 'OSMO';

const run = async powers => {
  const { consume: { zoe, agoricNames, bankManager, chainStorage } } = powers;
  const zoeService = await zoe;
  const names = await agoricNames;
  const bankMgr = await bankManager;
  const ammInstance = await E(names).lookup('instance', 'ammPool');

  const istIssuer = await E(names).lookup('issuer', 'IST');
  const ibcuistIssuer = await E(names).lookup('issuer', OTHER_ISSUER_NAME);
  const istBrand = await E(istIssuer).getBrand();
  const ibcuistBrand = await E(ibcuistIssuer).getBrand();
  const publicFacet = await E(zoeService).getPublicFacet(ammInstance);

  const openInvitation = await E(publicFacet).makeOpenPoolInvitation();
  const openSeat = await E(zoeService).offer(
    openInvitation, harden({}), harden({}),
    harden({ poolId: POOL_ID, issuerA: istIssuer, issuerB: ibcuistIssuer, feeBp: 30 }),
  );
  const openResult = await E(openSeat).getOfferResult();
  if (openResult.ok === false) throw Error(`open failed: ${openResult.reason}`);
  const { kwA, kwB } = openResult;
  console.log('test-ammpool: open result kwA/kwB', kwA, kwB);

  const bank = await E(bankMgr).getBankForAddress(ADDR);
  const istPurse = await E(bank).getPurse(istBrand);
  const ibcuistPurse = await E(bank).getPurse(ibcuistBrand);

  const istPayment = await E(istPurse).withdraw(harden({ brand: istBrand, value: IST_DEPOSIT }));
  const ibcuistPayment = await E(ibcuistPurse).withdraw(harden({ brand: ibcuistBrand, value: IBCUIST_DEPOSIT }));

  const depositInvitation = await E(publicFacet).makeDepositInvitation(POOL_ID);
  const proposal = harden({ give: { [kwA]: { brand: istBrand, value: IST_DEPOSIT }, [kwB]: { brand: ibcuistBrand, value: IBCUIST_DEPOSIT } } });
  const depositSeat = await E(zoeService).offer(depositInvitation, proposal, harden({ [kwA]: istPayment, [kwB]: ibcuistPayment }));
  const depositResult = await E(depositSeat).getOfferResult();

  const state = await E(publicFacet).getState(POOL_ID);
  const stateStr = { reserveA: String(state.reserveA), reserveB: String(state.reserveB), supplyLP: String(state.supplyLP) };

  const storageNode = await E(chainStorage).makeChildNode('testAmmPoolIbcuist');
  await E(storageNode).setValue(JSON.stringify({
    openOk: openResult.ok !== false, kwA, kwB,
    depositOk: depositResult && depositResult.ok !== false,
    depositReason: depositResult && depositResult.reason,
    minted: depositResult && String(depositResult.minted),
    state: stateStr,
  }));
};
run;
