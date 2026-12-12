const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const jquery = require('jquery');

const assets = path.resolve(__dirname, '../assets');
const source = (file) => fs.readFileSync(path.join(assets, file), 'utf8');

async function viewer(t, row, extra, prepare) {
  const dom = new JSDOM('<div id="main_section"></div>', {
    url: 'http://localhost/?menu=codein', runScripts: 'outside-only',
  });
  t.after(() => dom.window.close());
  const w = dom.window;
  w.$ = w.jQuery = jquery(w);
  w.TextEncoder = TextEncoder;
  w.iqCodein = {
    imgUrl:s=>'https://gateway.iqlabs.dev/img/'+s,renderUrl:s=>'https://gateway.iqlabs.dev/render/'+s,market:{enrich:async()=>[]},
    hasOwnRpc: () => false,
    estimateCost: () => ({ chunks: 1, total: 1 }),
    estimateSeconds: () => 1,
    readBoard: async () => ({ rows: [row], nextCursor: null }),
    readOne: async () => row,
    ...extra,
  };
  if (prepare) prepare(w); // browser globals the page reads while it starts
  w.$.ajax = ({ success }) => success(source('html/sections/code_in_v2.html'));
  w.eval(source('js/sections/pages/code_in_v2.js'));
  w.$.code_in_v2.init('synthetic-signature');
  await new Promise(setImmediate);
  return w;
}

test('feed treats record metadata as text, not HTML', async (t) => {
  const kind = '<img src=x onerror="window.injected=true">';
  const w = await viewer(t, { kind, body: 'synthetic', who: '<svg' });
  assert.equal(w.document.querySelector('#ci2_grid .tag').textContent, kind);
  assert.equal(w.document.querySelectorAll('#ci2_grid .m img, #ci2_grid .m svg').length, 0);
});

test('file records cannot create executable download links', async (t) => {
  const w = await viewer(t, { kind: 'file', body: 'javascript:window.injected=true' });
  assert.equal(w.document.querySelector('#ci2_view_body a'), null);
});

for (const [mime, tag] of [['image/png', 'img'], ['audio/wav', 'audio'], ['application/octet-stream', 'a']]) {
  test(`preserves ${mime} media rendering`, async (t) => {
    const body = `data:${mime};base64,AA==`;
    const w = await viewer(t, { kind: 'file', body });
    const el = w.document.querySelector(`#ci2_view_body ${tag}`);
    assert.ok(el);
    assert.equal(el.getAttribute(tag === 'a' ? 'href' : 'src'), body);
    if (tag === 'a') assert.equal(el.getAttribute('download'), 'codein-file');
  });
}

test('a pdf shows inline from a blob typed as pdf, with the download kept', async (t) => {
  const blobs = (w) => { w.URL.createObjectURL = () => 'blob:synthetic-pdf'; w.URL.revokeObjectURL = () => {}; };
  const w = await viewer(t, { kind: 'file', body: 'data:application/pdf;name=a.pdf;base64,JVBERi0=' }, null, blobs);
  const frame = w.document.querySelector('#ci2_view_body iframe.vpdf');
  assert.ok(frame);
  assert.match(frame.getAttribute('src'), /^blob:/);
  assert.ok(w.document.querySelector('#ci2_view_body a[download="a.pdf"]'));
  // a non-pdf file never gets a frame, whatever it claims to be
  const html = await viewer(t, { kind: 'file', body: 'data:text/html;base64,PGI+' }, null, blobs);
  assert.equal(html.document.querySelector('#ci2_view_body iframe'), null);
});

test('text inscriptions remain inert text', async (t) => {
  const body = '<script>window.injected=true</script>';
  const w = await viewer(t, { kind: 'text', body });
  assert.equal(w.document.querySelector('#ci2_view_hanlock').classList.contains('hide'), true);
  assert.equal(w.document.querySelector('#ci2_view_body pre').textContent, body);
  assert.equal(w.document.querySelector('#ci2_view_body script'), null);
});

test('check-profile links to the author wallet when the adapter supports it', async (t) => {
  const profileUrl = (wallet) => 'https://browser.iqlabs.dev/' + wallet;
  const w = await viewer(t, { kind: 'text', body: 'hi', who: 'ownerWallet123' }, { profileUrl });
  const btn = w.document.querySelector('#ci2_view_profile');
  assert.equal(btn.classList.contains('hide'), false);
  assert.equal(btn.getAttribute('href'), 'https://browser.iqlabs.dev/ownerWallet123');
});

test('check-profile stays hidden without an owner or a profile-capable adapter', async (t) => {
  const profileUrl = (wallet) => 'https://browser.iqlabs.dev/' + wallet;
  // owner present but adapter has no profileUrl (e.g. hood-in / EVM)
  const noProfile = await viewer(t, { kind: 'text', body: 'hi', who: 'ownerWallet123' });
  assert.equal(noProfile.document.querySelector('#ci2_view_profile').classList.contains('hide'), true);
  // profileUrl present but the row has no owner
  const noOwner = await viewer(t, { kind: 'text', body: 'hi' }, { profileUrl });
  assert.equal(noOwner.document.querySelector('#ci2_view_profile').classList.contains('hide'), true);
});

test('legacy music does not request chain data on unrelated pages', async (t) => {
  const dom = new JSDOM('<div id="main_section"></div>', { runScripts: 'outside-only' });
  t.after(() => dom.window.close());
  const w = dom.window;
  w.$ = w.jQuery = jquery(w);
  let reads = 0;
  w.bringCode = () => { reads++; return new Promise(() => {}); };
  w.eval(source('js/decoder/mp3_decoder.js'));
  await new Promise(setImmediate);
  void w.fetchMusicFromBlockchain();
  assert.equal(reads, 0);
});

test('legacy demo still fetches when its controls are mounted', async (t) => {
  const dom = new JSDOM('<audio id="mp3"></audio><button id="playbtn"></button><div class="mv_console_div"></div>', { runScripts: 'outside-only' });
  t.after(() => dom.window.close());
  const w = dom.window;
  w.$ = w.jQuery = jquery(w);
  let reads = 0;
  w.bringCode = async () => { reads++; return { base64Str: 'AA==' }; };
  w.URL.createObjectURL = () => 'blob:synthetic-audio';
  w.eval(source('js/decoder/mp3_decoder.js'));
  await new Promise(setImmediate);
  assert.equal(reads, 0);
  await w.fetchMusicFromBlockchain();
  assert.equal(reads, 1);
  assert.equal(w.document.querySelector('#mp3 source').src, 'blob:synthetic-audio');
  assert.equal(w.document.querySelector('#playbtn').innerText, 'Start');
});

// --- quantum encryption (hanLock) -------------------------------------------
const hanlock = require('hanlock');
const lockPassword = '달빛고양이춤추는바다별';
const settle = async (check) => { for (let i = 0; i < 400 && !check(); i++) await new Promise((r) => setTimeout(r, 10)); };

async function lockedViewer(t, inner, extra) {
  const body = await hanlock.encrypt(JSON.stringify(inner), lockPassword);
  const w = await viewer(t, { kind: 'locked', body, who: 'ownerWallet123' }, extra);
  w.hanlock = hanlock;
  return { w, body };
}

test('a locked record shows its ciphertext and a password prompt, not its content', async (t) => {
  const { w, body } = await lockedViewer(t, { kind: 'text', body: 'top secret' });
  assert.match(w.document.querySelector('#ci2_grid .th').textContent, /^\[ quantum lock \]/);
  assert.equal(w.document.querySelector('#ci2_grid .tag').textContent, 'quantum lock');
  const about = w.document.querySelector('#ci2_view_hanlock');
  assert.equal(about.classList.contains('hide'), false);
  assert.equal(about.getAttribute('href'), 'https://x.com/Im_zo_sol/status/1950904435699552631');
  assert.ok(w.document.querySelector('#ci2_view_body .vlock input'));
  assert.equal(w.document.querySelector('#ci2_view_body .vlock pre').textContent, body);
  assert.equal(w.document.querySelectorAll('#ci2_view_body .vlock button').length, 1);
  assert.equal(w.document.querySelector('#ci2_view_body').textContent.includes('top secret'), false);
});

test('the right password opens a locked record as its real kind', async (t) => {
  const image = 'data:image/png;base64,AA==';
  const { w } = await lockedViewer(t, { kind: 'image', body: image });
  w.document.querySelector('#ci2_view_body .vlock input').value = lockPassword;
  w.document.querySelectorAll('#ci2_view_body .vlock button')[0].click();
  await settle(() => w.document.querySelector('#ci2_view_body img'));
  assert.equal(w.document.querySelector('#ci2_view_body img').getAttribute('src'), image);
  assert.match(w.document.querySelector('#ci2_view_meta').textContent, /quantum lock · image$/);
  assert.equal(w.document.querySelector('#ci2_view_hanlock').classList.contains('hide'), false);
});

test('a wrong password says so and reveals nothing', async (t) => {
  const { w } = await lockedViewer(t, { kind: 'text', body: 'top secret' });
  w.document.querySelector('#ci2_view_body .vlock input').value = '달빛고양이춤추는바다꿈';
  w.document.querySelectorAll('#ci2_view_body .vlock button')[0].click();
  await settle(() => w.document.querySelector('#ci2_view_body .status').textContent === 'wrong password.');
  assert.equal(w.document.querySelector('#ci2_view_body .status').textContent, 'wrong password.');
  assert.equal(w.document.querySelector('#ci2_view_body').textContent.includes('top secret'), false);
});

test('a locked record cannot smuggle a kind the board does not write', async (t) => {
  const { w } = await lockedViewer(t, { kind: 'token', body: '{"mint":"x"}' });
  w.document.querySelector('#ci2_view_body .vlock input').value = lockPassword;
  w.document.querySelectorAll('#ci2_view_body .vlock button')[0].click();
  await settle(() => w.document.querySelector('#ci2_view_body .status').textContent === 'wrong password.');
  assert.ok(w.document.querySelector('#ci2_view_body .vlock'));
});

test('the owner can hand a locked record to the launchpad, opened or not', async (t) => {
  const provider = { publicKey: { toString: () => 'ownerWallet123' }, on() {}, removeListener() {} };
  const extra = { connectWallet: async () => 'ownerWallet123', getWalletProvider: () => provider, getWallets: () => [] };
  const hidden = (w, id) => w.document.querySelector(id).classList.contains('hide');
  const { w } = await lockedViewer(t, { kind: 'text', body: 'top secret' }, extra);
  w.$('#ci2_connect').trigger('click');
  await new Promise(setImmediate);
  w.$('#ci2_grid .rec').first().trigger('click');
  await new Promise(setImmediate);
  assert.equal(hidden(w, '#ci2_view_token') || hidden(w, '#ci2_view_nft'), false);
  assert.match(w.document.querySelector('#ci2_view_nft').getAttribute('href'), /single=synthetic-signature$/);
  w.document.querySelector('#ci2_view_body .vlock input').value = lockPassword;
  w.document.querySelectorAll('#ci2_view_body .vlock button')[0].click();
  await settle(() => w.document.querySelector('#ci2_view_body > pre'));
  assert.equal(hidden(w, '#ci2_view_token') || hidden(w, '#ci2_view_nft'), false);
});

test('turning the lock on quotes the encrypted size and needs a 10 character password', async (t) => {
  const sizes = [];
  const w = await viewer(t, { kind: 'text', body: 'hi' }, { estimateCost: (bytes) => { sizes.push(bytes); return { chunks: 1, total: 1 }; } });
  w.hanlock = hanlock;
  const $ = w.$;
  $('#ci2_text').val('a'.repeat(1000)).trigger('input');
  const plain = sizes.at(-1);
  $('#ci2_lock_toggle').trigger('click');
  const password = $('#ci2_lock_pw').val();
  assert.equal([...password].length, 20);
  assert.match(password, /^[가-힣]{20}$/);
  const locked = sizes.at(-1);
  const real = Buffer.byteLength(JSON.stringify({ kind: 'locked', who: '',
    body: await hanlock.encrypt(JSON.stringify({ kind: 'text', body: 'a'.repeat(1000) }), password) }));
  assert.equal(locked, real);
  assert.ok(locked > plain * 1.7 && locked < plain * 2);
  assert.equal($('#ci2_go').prop('disabled'), false);
  $('#ci2_lock_pw').val('짧은비번').trigger('input');
  assert.equal($('#ci2_go').prop('disabled'), true);
  assert.match($('#ci2_go').text(), /PASSWORD NEEDS 10\+/);
  $('#ci2_lock_pw').val('my own long passphrase').trigger('input'); // typed passwords are allowed
  assert.equal($('#ci2_go').prop('disabled'), false);
  $('#ci2_lock_toggle').trigger('click'); // off again
  assert.equal(sizes.at(-1), plain);
});

test('a large inscription is quoted, not capped', async (t) => {
  const w = await viewer(t, { kind: 'text', body: 'hi' }, {
    estimateCost: () => ({ chunks: 300, total: 30000000 }),
    estimateSeconds: (bytes) => Math.ceil(bytes / 1024 * 0.2),
  });
  const $ = w.$;
  $('#ci2_text').val('a'.repeat(1024 * 1024)).trigger('input');
  assert.equal($('#ci2_go').prop('disabled'), false);
  assert.equal($('#ci2_go').text(), 'FUND + INSCRIBE / 1 SIGNATURE');
  assert.equal($('#ci2_time').text(), '~3 min');
  assert.equal($('#ci2_total').text(), '0.0300 SOL');
  assert.equal(w.document.querySelector('#ci2_overcap'), null);
  assert.equal(w.document.querySelector('#ci2_cap_choice'), null);
  assert.equal(/shrink/i.test(w.document.querySelector('#ci2_compose').textContent), false);
});

// --- resume after a reload ---------------------------------------------------
// The slice of IndexedDB the page uses, backed by a Map two "page loads" share.
function fakeIndexedDB(data) {
  return { open() {
    const request = {};
    const store = {
      get: (key) => ({ result: data.get(key) }),
      put: (value, key) => { data.set(key, structuredClone(value)); return {}; },
      delete: (key) => { data.delete(key); return {}; },
    };
    request.result = { createObjectStore() {}, close() {}, transaction() {
      const tx = { objectStore: () => store };
      setImmediate(() => tx.oncomplete());
      return tx;
    } };
    setImmediate(() => { request.onupgradeneeded(); request.onsuccess(); });
    return request;
  } };
}
const idle = async () => { for (let i = 0; i < 6; i++) await new Promise(setImmediate); };

async function resumeViewer(t, data, inscribe) {
  const provider = { publicKey: { toString: () => 'ownerWallet123' }, on() {}, removeListener() {}, signMessage: async () => new Uint8Array(64) };
  const w = await viewer(t, { kind: 'text', body: 'hi', who: 'someoneElse' }, {
    connectWallet: async () => 'ownerWallet123', getWalletProvider: () => provider, getWallets: () => [],
    deriveBurner: async () => ({ publicKey: 'burner' }), connect: () => ({}), getSpeed: () => 'auto', recommendSpeed: () => 'light',
    sweep: async () => 0, notify: async () => {}, viewUrl: (sig) => 'https://iqlabs.dev/?post=' + sig, inscribe,
  }, (w) => { w.indexedDB = fakeIndexedDB(data); w.alert = () => {}; w.confirm = () => true; });
  return w;
}

test('an inscription that stops midway is offered again after a reload and resumes with the same bytes', async (t) => {
  const data = new Map();
  const sent = [];
  const first = await resumeViewer(t, data, async (args) => { sent.push(args.body); throw new Error('block height exceeded'); });
  await idle();
  assert.equal(first.document.querySelector('#ci2_resume').classList.contains('hide'), true);
  first.$('#ci2_text').val('a long inscription');
  first.$('#ci2_go').trigger('click');
  await settle(() => !first.document.querySelector('#ci2_retry').classList.contains('hide'));
  assert.deepEqual(data.get('current'), { pay: { kind: 'text', body: 'a long inscription' }, author: 'ownerWallet123' });

  // reload: a fresh page over the same browser storage
  const second = await resumeViewer(t, data, async (args) => { sent.push(args.body); return { sig: 'resumedSignature' }; });
  await settle(() => !second.document.querySelector('#ci2_resume').classList.contains('hide'));
  assert.match(second.document.querySelector('#ci2_resume_what').textContent, /^text · 0\.1 KB · wallet owne\.\.\.t123$/);
  second.$('#ci2_resume_go').trigger('click');
  await settle(() => !second.document.querySelector('#ci2_done').classList.contains('hide'));
  assert.deepEqual(sent, ['a long inscription', 'a long inscription']);
  assert.equal(second.document.querySelector('#ci2_refund').classList.contains('hide'), true); // nothing came back
  await idle();
  assert.equal(data.has('current'), false);
  assert.equal(second.document.querySelector('#ci2_resume').classList.contains('hide'), true);
});

test('a locked inscription resumes with the ciphertext it started with', async (t) => {
  const data = new Map();
  const sent = [];
  const first = await resumeViewer(t, data, async (args) => { sent.push(args); throw new Error('block height exceeded'); });
  first.hanlock = hanlock;
  first.$('#ci2_text').val('top secret');
  first.$('#ci2_lock_toggle').trigger('click');
  first.$('#ci2_go').trigger('click');
  await settle(() => !first.document.querySelector('#ci2_retry').classList.contains('hide'));
  const second = await resumeViewer(t, data, async (args) => { sent.push(args); return { sig: 'resumedSignature' }; });
  await settle(() => !second.document.querySelector('#ci2_resume').classList.contains('hide'));
  assert.match(second.document.querySelector('#ci2_resume_what').textContent, /^quantum lock · /);
  second.$('#ci2_resume_go').trigger('click');
  await settle(() => !second.document.querySelector('#ci2_done').classList.contains('hide'));
  assert.equal(sent[0].kind, 'locked');
  assert.equal(sent[1].body, sent[0].body);
});

test('discarding an unfinished inscription clears it and sweeps the burner', async (t) => {
  const data = new Map([['current', { pay: { kind: 'text', body: 'x' }, author: 'ownerWallet123' }]]);
  let swept = 0;
  const w = await resumeViewer(t, data, async () => ({ sig: 's' }));
  w.iqCodein.sweep = async () => { swept++; return 5000; };
  await settle(() => !w.document.querySelector('#ci2_resume').classList.contains('hide'));
  assert.equal(w.document.querySelector('#ci2_resume').classList.contains('hide'), false);
  w.$('#ci2_resume_drop').trigger('click');
  await settle(() => swept === 1);
  assert.equal(data.has('current'), false);
  assert.equal(w.document.querySelector('#ci2_resume').classList.contains('hide'), true);
});

test('another wallet cannot resume an inscription it did not start', async (t) => {
  const data = new Map([['current', { pay: { kind: 'text', body: 'x' }, author: 'aDifferentWallet99' }]]);
  let calls = 0;
  const w = await resumeViewer(t, data, async () => { calls++; return { sig: 's' }; });
  await settle(() => !w.document.querySelector('#ci2_resume').classList.contains('hide'));
  assert.equal(w.document.querySelector('#ci2_resume').classList.contains('hide'), false);
  w.$('#ci2_resume_go').trigger('click');
  await idle(); await idle();
  assert.equal(calls, 0);
  assert.equal(data.has('current'), true);
});

test('the done screen says how much of the funding came back', async (t) => {
  const w = await resumeViewer(t, new Map(), async () => ({ sig: 'doneSignature', refunded: 81234567 }));
  w.$('#ci2_text').val('gm');
  w.$('#ci2_go').trigger('click');
  await settle(() => !w.document.querySelector('#ci2_done').classList.contains('hide'));
  const refund = w.document.querySelector('#ci2_refund');
  assert.equal(refund.classList.contains('hide'), false);
  assert.equal(refund.textContent, '// 0.0812 SOL of the funding was not spent and went back to your wallet.');
});
