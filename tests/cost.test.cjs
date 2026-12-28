const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

async function costs(sender = '') {
  const context = vm.createContext({});
  const module = new vm.SourceTextModule(fs.readFileSync(path.resolve(__dirname, '../assets/js/codein/cost.js'), 'utf8'), { context });
  const contract = {
    PROGRAM_ID: 'iq', getCodeAccountPda: () => 'code',
    getUserInventoryPda: () => 'inventory', getUserPda: () => 'state',
  };
  await module.link(() => new vm.SyntheticModule(['contract', 'constants', 'getSenderUrl'], function () {
    this.setExport('getSenderUrl', () => sender);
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
    assert.equal(estimateCost(45600, { accountRent: quoted }).rent, 1211040 + expected);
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
 const {estimateCost}=await costs();
 for(const [bytes,fee] of [[100,1000000],[3400,3000000],[7200,3000000],[36000,5000000]]) {
  const c=estimateCost(bytes,{accountRent:0});
  assert.equal(c.codeInFee,fee);
  assert.equal(c.total-c.network-c.codeInFee-c.rent,10000000+890880); // retry margin + the rent floor at the default rate
 }
});

test('budgets follow the rent rate read from the chain', async () => {
  const { estimateCost, syncRent, rentFloor } = await costs();
  const before = estimateCost(45600);
  assert.equal(before.rent, 1211040 + 69307680); // the rate assumed until the chain is read
  await syncRent({ getMinimumBalanceForRentExemption: async (bytes) => (bytes + 128) * 2575 });
  assert.equal(rentFloor(), 329600);
  const after = estimateCost(45600);
  assert.equal(after.rent, (46 + 128) * 2575 + (4215 + 4213 + 1146 + 3 * 128) * 2575);
  assert.equal(before.total - after.total, (46 + 4215 + 4213 + 1146 + 5 * 128) * (6960 - 2575)); // only rent moved
});

test('the time estimate follows the sender', async () => {
  assert.equal((await costs()).estimateSeconds(1024 * 1024), 205);
  assert.equal((await costs('https://sender')).estimateSeconds(1024 * 1024), 11);
});
