const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const jquery = require('jquery');

const assets = path.resolve(__dirname, '../assets');
const source = (file) => fs.readFileSync(path.join(assets, file), 'utf8');

async function viewer(t, row, extra) {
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
