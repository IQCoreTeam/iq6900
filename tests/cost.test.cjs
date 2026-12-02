const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

async function costs() {
  const context = vm.createContext({});
  const module = new vm.SourceTextModule(fs.readFileSync(path.resolve(__dirname, '../assets/js/codein/cost.js'), 'utf8'), { context });
  const contract = {
    PROGRAM_ID: 'iq', getCodeAccountPda: () => 'code',
    getUserInventoryPda: () => 'inventory', getUserPda: () => 'state',
  };
  await module.link(() => new vm.SyntheticModule(['contract', 'constants'], function () {
    this.setExport('contract', contract);
    this.setExport('constants', { CODE_ACCOUNT_SPACE: 4215, USER_INVENTORY_SPACE: 4213 });
  }, { context }));
  await module.evaluate();
  return module.namespace;
}

for (const scenario of ['fresh', 'legacy', 'initialized', 'foreign-owner']) {
  test(`rent quote handles ${scenario} accounts`, async () => {
    const { getAccountRent, estimateCost } = await costs();
    const rent = (size) => (size + 128) * 6960;
    const sizes = scenario === 'legacy' ? [1019, 1017, 1146] : [4215, 4213, 1146];
    const accounts = scenario === 'fresh' ? [null, null, null] : sizes.map((size) => ({
      data: new Uint8Array(size), lamports: rent(size), owner: { equals: () => scenario !== 'foreign-owner' },
    }));
    const connection = { getMultipleAccountsInfo: async () => accounts, getMinimumBalanceForRentExemption: async (size) => rent(size) };
    if (scenario === 'foreign-owner') return assert.rejects(getAccountRent(connection, 'synthetic'), /owner/);
    const quoted = await getAccountRent(connection, 'synthetic');
    const expected = scenario === 'fresh' ? 69307680 : scenario === 'legacy' ? (4215 - 1019 + 4213 - 1017) * 6960 : 0;
    assert.equal(quoted, expected);
    assert.equal(estimateCost(45600, { accountRent: quoted }).rent, 1545120 + expected);
  });
}

test('a failed rent quote prevents returning an invented budget', async () => {
  const { getAccountRent } = await costs();
  await assert.rejects(getAccountRent({
    getMultipleAccountsInfo: async () => [null, null, null],
    getMinimumBalanceForRentExemption: async () => { throw new Error('RPC unavailable'); },
  }, 'synthetic'), /RPC unavailable/);
});

test('upstream method fees and retry reserve coexist with quoted account rent', async () => {
  const { estimateCost } = await costs();
  for (const [bytes, fee] of [[100, 1000000], [3400, 3000000], [7200, 3000000], [36000, 5000000]]) {
    const c = estimateCost(bytes, { accountRent: 0 });
    assert.equal(c.codeInFee, fee);
    assert.equal(c.rent, (94 + 128) * 5080);
    assert.equal(c.total - c.network - c.codeInFee - c.rent, 10000000 + 128 * 5080);
  }
});

for (const rate of [5080, 696]) {
  test(`dynamic rent tracks live SIMD-0437 rate (${rate} lamports/byte)`, async () => {
    const { getAccountRent, estimateCost, getRentMin } = await costs();
    const rent = (size) => (size + 128) * rate;
    const initBytes = 4215 + 4213 + 1146 + 3 * 128;
    const sized = [4215, 4213, 1146].map((size) => ({
      data: new Uint8Array(size), lamports: rent(size), owner: { equals: () => true },
    }));
    const conn = {
      getMultipleAccountsInfo: async () => sized,
      getMinimumBalanceForRentExemption: async (size) => rent(size),
    };
    assert.equal(await getAccountRent(conn, 'synthetic'), 0);
    assert.equal(await getRentMin(conn), 128 * rate);

    const returning = estimateCost(100, { accountRent: 0 });
    assert.equal(returning.rent, (94 + 128) * rate);
    assert.equal(returning.total - returning.network - returning.codeInFee - returning.rent, 10000000 + 128 * rate);

    const preQuote = estimateCost(100);
    assert.equal(preQuote.rent, (94 + 128) * rate + initBytes * rate);
  });
}

test('initialized account quote keeps fallback when baseline rent lookup fails', async () => {
  const { getAccountRent, estimateCost } = await costs();
  const sized = [4215, 4213, 1146].map((size) => ({
    data: new Uint8Array(size), lamports: 1, owner: { equals: () => true },
  }));
  const before = estimateCost(100, { accountRent: 0 });
  assert.equal(await getAccountRent({
    getMultipleAccountsInfo: async () => sized,
    getMinimumBalanceForRentExemption: async () => { throw new Error('temporary RPC glitch'); },
  }, 'synthetic'), 0);
  assert.equal(estimateCost(100, { accountRent: 0 }).rent, before.rent);
});
