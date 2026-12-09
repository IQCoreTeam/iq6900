const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Loads the real soltube.js and cost.js; the chain-facing modules are spies.
async function loadSoltube(calls, stored = {}) {
  const localStorage = {
    getItem: (key) => stored[key] ?? null,
    setItem: (key, value) => { stored[key] = value; },
    removeItem: (key) => { delete stored[key]; },
  };
  const context = vm.createContext({ console, TextEncoder, crypto: globalThis.crypto, localStorage });
  const source = (name) => new vm.SourceTextModule(fs.readFileSync(path.resolve(__dirname, '../assets/js/codein', name), 'utf8'), { context });
  const imports = {
    '@iqlabs-official/solana-sdk': {
      contract: { PROGRAM_ID: 'iq', getCodeAccountPda: () => 'code', getUserInventoryPda: () => 'inventory', getUserPda: () => 'state' },
      constants: { CODE_ACCOUNT_SPACE: 4215, USER_INVENTORY_SPACE: 4213 },
      getSenderUrl: () => '',
      writer: { codeIn: async (input, data, filename, method, filetype) => { calls.push(['codeIn', data, filetype, filename]); return 'video-signature'; } },
    },
    './feed.js?v=2': { soltubeSeed: 'soltube-seed', commentsSeed: 'comments-seed', commentAnchor: (src) => 'anchor:' + src },
    './inscribe.js?v=15': {
      topUp: async (connection, wallet, burner, target) => { calls.push(['topUp', target]); },
      sweep: async () => { calls.push(['sweep']); return 0; },
      writeFeedRow: async ({ tableSeed, row, anchors }) => { calls.push(['row', tableSeed, JSON.parse(row), anchors]); return 'row-signature'; },
    },
  };
  const module = source('soltube.js');
  await module.link((name) => {
    if (name === './cost.js?v=10') return source('cost.js');
    const values = imports[name];
    assert.ok(values, `unexpected import: ${name}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
      for (const [key, value] of Object.entries(values)) this.setExport(key, value);
    }, { context });
  });
  await module.evaluate();
  return module.namespace;
}

const upload = {
  connection: { getMultipleAccountsInfo: async () => [null, null, null], getMinimumBalanceForRentExemption: async () => 1000 },
  wallet: { publicKey: { toBase58: () => 'owner' } },
  burner: { publicKey: 'burner' },
  video: 'data:video/mp4;base64,' + 'A'.repeat(40000),
  card: { title: 'first clip', poster: 'data:image/webp;base64,AAAA', dur: 48, res: 480, size: 30000 },
  onStage: () => {},
};

test('an upload funds once, inscribes the video, then lists it by its signature', async () => {
  const calls = [], stored = {};
  const { uploadVideo, videoBudget } = await loadSoltube(calls, stored);
  const result = await uploadVideo(upload);
  assert.deepEqual({ ...result }, { sig: 'row-signature', src: 'video-signature', refunded: 0 }); // spread: the result comes from the vm realm
  assert.deepEqual(calls.map((c) => c[0]), ['topUp', 'codeIn', 'row', 'sweep']);
  assert.deepEqual(calls[1].slice(1), [upload.video, 'video/mp4', 'video.mp4']);
  assert.deepEqual(calls[2].slice(1, 3), ['soltube-seed', { src: 'video-signature', ...upload.card, who: 'owner' }]);
  // The row is sized with an 88-char placeholder signature; the budget covers both writes.
  const rowBytes = JSON.stringify({ src: '1'.repeat(88), ...upload.card, who: 'owner' }).length;
  assert.equal(calls[0][1], videoBudget(upload.video.length, rowBytes, 3000).total);
  assert.deepEqual(stored, {});
});

test('a retry of the same file reuses the landed video instead of paying for it twice', async () => {
  const calls = [], stored = {};
  const failing = await loadSoltube(calls, stored);
  // First attempt: the video lands, the row write fails.
  const { uploadVideo } = failing;
  const original = calls.push.bind(calls);
  calls.push = (entry) => { if (entry[0] === 'row' && !calls.retried) { calls.retried = true; throw new Error('rpc dropped'); } return original(entry); };
  await assert.rejects(uploadVideo(upload), /rpc dropped/);
  assert.equal(JSON.parse(stored.iq6900_soltube_pending).src, 'video-signature');

  const firstFunding = calls[0][1];
  calls.length = 0;
  assert.deepEqual({ ...await uploadVideo(upload) }, { sig: 'row-signature', src: 'video-signature', refunded: 0 });
  assert.deepEqual(calls.map((c) => c[0]), ['topUp', 'row', 'sweep']);
  assert.ok(calls[0][1] < firstFunding, 'the retry funds only the row');
  assert.deepEqual(stored, {});
});

test('a different file does not reuse another upload\'s video', async () => {
  const calls = [], stored = { iq6900_soltube_pending: JSON.stringify({ id: 'someone-else', src: 'old-signature' }) };
  const { uploadVideo } = await loadSoltube(calls, stored);
  assert.equal((await uploadVideo(upload)).src, 'video-signature');
  assert.ok(calls.some((c) => c[0] === 'codeIn'));
});

test('stages are reported in order and the refund is returned', async () => {
  const calls = [], stages = [];
  const { uploadVideo } = await loadSoltube(calls);
  calls.push = (entry) => { stages.push(entry[0]); return 0; };
  await uploadVideo({ ...upload, onStage: (stage) => stages.push(stage) });
  assert.deepEqual(stages, ['topUp', 'funded', 'codeIn', 'listing', 'row', 'refund', 'sweep']);
});

test('the budget splits what is spent from what comes back', async () => {
  const { videoBudget } = await loadSoltube([]);
  const budget = videoBudget(6 * 1024 * 1024, 20000, 69307680);
  assert.equal(budget.seconds, Math.ceil((6 * 1024 * 1024 + 20000) / 1024 * 0.2));
  // 6 MB = 1748 chunks: a fee per chunk and the session account, plus the 6-chunk list row.
  assert.equal(budget.chunks, 1748);
  assert.equal(budget.network, (1748 + 2) * 5000 + 1211040 + (6 + 2) * 5000);
  assert.equal(budget.fee, 5000000 + 3000000);
  assert.equal(budget.accountRent, 69307680);
  assert.equal(budget.network + budget.fee + budget.accountRent + budget.buffer, budget.total);
});

test('a comment lists under its video and tops the burner up only when it runs dry', async () => {
  const calls = [];
  const { postComment } = await loadSoltube(calls, {});
  const comment = (balance) => postComment({ ...upload, connection: { ...upload.connection, getBalance: async () => balance }, src: 'video-signature', body: 'nice', parent: '' });
  const out = await comment(0);
  assert.deepEqual({ sig: out.sig, row: { ...out.row } }, { sig: 'row-signature', row: { video: 'video-signature', body: 'nice', parent: '', who: 'owner' } });
  assert.deepEqual(calls.map((c) => c[0]), ['topUp', 'row']);
  assert.equal(calls[0][1], 20_000_000); // an empty burner is filled for the comments after this one too
  assert.deepEqual([calls[1][1], calls[1][2], [...calls[1][3]]], ['comments-seed', { video: 'video-signature', body: 'nice', parent: '', who: 'owner' }, ['anchor:video-signature']]); // spread: the array comes from the vm realm
  calls.length = 0;
  await comment(20_000_000);
  assert.deepEqual(calls.map((c) => c[0]), ['row']); // a funded burner: no wallet popup
});

test('uploadVideo forwards video/webm mime and video.webm filename', async () => {
  const calls = [], stored = {};
  const { uploadVideo } = await loadSoltube(calls, stored);
  const webmVideo = 'data:video/webm;base64,' + 'A'.repeat(40000);
  const result = await uploadVideo({ ...upload, video: webmVideo });
  assert.equal(result.src, 'video-signature');
  assert.deepEqual(calls[1].slice(1), [webmVideo, 'video/webm', 'video.webm']);
});

test('quoteVideo and uploadVideo enforce the 100 MiB raw media cap before funding', async () => {
  const calls = [], stored = {};
  const { uploadVideo, quoteVideo, MAX_MEDIA_BYTES } = await loadSoltube(calls, stored);
  assert.equal(MAX_MEDIA_BYTES, 100 * 1024 * 1024);
  // 100 MiB + 3 raw bytes in base64 = ((100*1024*1024 + 3) / 3) * 4 chars, built via a small fake dataUrl string-like wrapper?
  // Build a minimal real base64 string whose decoded byte count is 100 MiB + 1 byte (139,810,136 base64 chars).
  const overRawBytes = MAX_MEDIA_BYTES + 3;
  const overB64Len = Math.ceil(overRawBytes / 3) * 4;
  const oversized = 'data:video/mp4;base64,' + 'A'.repeat(overB64Len);
  await assert.rejects(quoteVideo({ ...upload, video: oversized }), /100 MiB/);
  await assert.rejects(uploadVideo({ ...upload, video: oversized }), /100 MiB/);
  assert.deepEqual(calls, [], 'must reject before topUp or codeIn');
});
