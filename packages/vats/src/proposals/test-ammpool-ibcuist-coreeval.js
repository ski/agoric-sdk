/* global E, harden */
/// <reference types="@agoric/vats/src/core/core-eval-env"/>
// Issue #254 verification (real onramp/offramp plan, Phase 1) — a direct Zoe-level test that the
// vbank.params.allowed_monitoring_accounts fix actually makes a bridged asset USABLE in Zoe, not just
// readable via getCurrentAmount(). Opens an IST:IBCUIST ammPool and deposits real value from bootstrap's own
// bank purses via a direct E(zoe).offer() call (bypassing the smart-wallet bridge entirely — this only proves
// the ERTP/Zoe layer works; the smart-wallet UI path is a separate, already-proven mechanism, ADR 0107).
const POOL_ID = 'IST:IBCUIST-test';
const IST_DEPOSIT = 1000000000n; // 1000 IST
const IBCUIST_DEPOSIT = 15000n; // leave a buffer under the confirmed 18000 balance
const ADDR = 'agoric1peuslhslj5jz9fx7r0urt9xgnqlk2q8x96kn7k';

const run = async powers => {
  const { consume: { zoe, agoricNames, bankManager, chainStorage }, instance } = powers;
  const ammInstance = await instance.consume.ammPool;
  const zoeService = await zoe;
  const names = await agoricNames;
  const bankMgr = await bankManager;

  const istIssuer = await E(names).lookup('issuer', 'IST');
  const ibcuistIssuer = await E(names).lookup('issuer', 'IBCUIST');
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
  console.log('test-ammpool: pool state after deposit', JSON.stringify(state));

  const storageNode = await E(chainStorage).makeChildNode('testAmmPoolIbcuist');
  await E(storageNode).setValue(JSON.stringify({
    openOk: openResult.ok !== false, kwA, kwB,
    depositOk: depositResult && depositResult.ok !== false,
    depositReason: depositResult && depositResult.reason,
    state,
  }));
};
run;
