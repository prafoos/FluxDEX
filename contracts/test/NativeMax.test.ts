import { strict as assert } from "node:assert";
import { nativeMaxAmount, nativeMaxGas } from "../../frontend/src/lib/nativeMax";

describe("Native MAX gas reserve", function () {
  for (const [policy, gas] of Object.entries(nativeMaxGas)) {
    it(`${policy} reserves its entire fee budget without exceeding the wallet balance`, function () {
      const wallet = 10n ** 18n;
      const price = 1_123_456_789n;
      const max = nativeMaxAmount(wallet, gas, price);
      assert(max !== undefined && max > 0n && max < wallet);
      assert.equal(wallet - max, gas * price);
    });
    it(`${policy} cannot exhaust a wallet with an absent fee estimate or unfunded gas reserve`, function () {
      const price = 100n;
      assert.equal(nativeMaxAmount(gas * price, gas, undefined), undefined);
      assert.equal(nativeMaxAmount(gas * price, gas, 0n), undefined);
      assert.equal(nativeMaxAmount(gas * price, gas, price), 0n);
      assert.equal(nativeMaxAmount(gas * price - 1n, gas, price), 0n);
    });
  }
});
