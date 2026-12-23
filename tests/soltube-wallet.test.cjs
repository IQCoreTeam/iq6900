const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');
const jquery = require('jquery');

const assets = path.resolve(__dirname, '../assets');
const source = (file) => fs.readFileSync(path.join(assets, file), 'utf8');

const PHANTOM_ADDR = 'Phan1111111111111111111111111111111111111111';
const SOLFLARE_ADDR = 'Solf2222222222222222222222222222222222222222';
const VIDEO_SRC = '1'.repeat(88);
const VIDEO_SIG = '2'.repeat(88);

function makeProvider(name, address, opts = {}) {
  const calls = [];
  const provider = {
    name,
    publicKey: null,
    calls,
    async connect(connectOpts) {
      calls.push(['connect', connectOpts || null]);
      if (connectOpts && connectOpts.onlyIfTrusted && opts.untrusted) throw new Error('not trusted');
      if (opts.rejectConnect) throw new Error(name + ' rejected');
      provider.publicKey = { toBase58: () => address };
      return { publicKey: provider.publicKey };
    },
    async disconnect() {
      calls.push(['disconnect']);
      provider.publicKey = null;
    },
    async signMessage(bytes) {
      calls.push(['signMessage', address]);
      return { signature: new Uint8Array([1, 2, 3, 4]) };
    },
    async signTransaction(tx) {
      calls.push(['signTransaction', address]);
      return tx;
    },
  };
  return provider;
}

async function loadWalletsModule({ phantom, backpack, standard = [], stored = {} } = {}) {
  const localStorage = {
    getItem: (key) => (Object.prototype.hasOwnProperty.call(stored, key) ? stored[key] : null),
    setItem: (key, value) => { stored[key] = String(value); },
    removeItem: (key) => { delete stored[key]; },
  };
  const win = new EventTarget();
  if (phantom) win.phantom = { solana: phantom };
  if (backpack) win.backpack = backpack;

  class PublicKey {
    constructor(value) { this.value = value; }
    toBase58() { return typeof this.value === 'string' ? this.value : String(this.value); }
  }
  const context = vm.createContext({
    window: win,
    localStorage,
    CustomEvent,
    Event,
    console,
    setTimeout,
    clearTimeout,
  });
  const mod = new vm.SourceTextModule(source('js/codein/wallets.js'), { context });
  await mod.link((name) => {
    assert.equal(name, '@solana/web3.js');
    const exports = { PublicKey, Transaction: class {}, VersionedTransaction: class {} };
    return new vm.SyntheticModule(Object.keys(exports), function () {
      for (const [k, v] of Object.entries(exports)) this.setExport(k, v);
    }, { context });
  });
  await mod.evaluate();

  for (const wallet of standard) {
    win.dispatchEvent(new CustomEvent('wallet-standard:register-wallet', {
      detail: (reg) => reg.register(wallet),
    }));
  }

  return { wallets: mod.namespace, stored, win };
}

function makeStandardWallet(name, address, opts = {}) {
  const calls = [];
  const account = { address, publicKey: address, chains: ['solana:mainnet'] };
  return {
    name,
    icon: null,
    chains: ['solana:mainnet'],
    accounts: [],
    calls,
    features: {
      'standard:connect': {
        async connect(connectOpts) {
          calls.push(['connect', connectOpts || null]);
          if (connectOpts && connectOpts.silent && opts.untrusted) throw new Error('not trusted');
          return { accounts: [account] };
        },
      },
      'standard:disconnect': {
        async disconnect() { calls.push(['disconnect']); },
      },
      'solana:signMessage': {
        async signMessage() {
          calls.push(['signMessage', address]);
          return [{ signature: new Uint8Array([9, 8, 7, 6]) }];
        },
      },
      'solana:signTransaction': {
        async signTransaction({ transaction }) {
          calls.push(['signTransaction', address]);
          return [{ signedTransaction: transaction }];
        },
      },
    },
  };
}

async function flush(ticks = 6) {
  for (let i = 0; i < ticks; i++) await new Promise(setImmediate);
}

async function mountSoltube(t, { stored = {}, phantomOpts = {}, solflareOpts = {}, singleWallet = false } = {}) {
  const phantom = makeProvider('Phantom', PHANTOM_ADDR, phantomOpts);
  const solflare = singleWallet ? null : makeStandardWallet('Solflare', SOLFLARE_ADDR, solflareOpts);
  const { wallets } = await loadWalletsModule({
    phantom,
    standard: solflare ? [solflare] : [],
    stored,
  });

  const dom = new JSDOM('<div id="main_section"></div>', {
    url: 'http://localhost/?menu=soltube',
    runScripts: 'outside-only',
  });
  t.after(() => dom.window.close());
  const w = dom.window;
  w.$ = w.jQuery = jquery(w);
  w.TextEncoder = TextEncoder;
  w.matchMedia = () => ({ matches: false });
  w.fetch = async () => ({ status: 200 });
  w.HTMLMediaElement.prototype.load = () => {};
  w.HTMLMediaElement.prototype.pause = () => {};
  w.HTMLMediaElement.prototype.play = async () => {};

  w.HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
    this.setAttribute('open', '');
  };
  w.HTMLDialogElement.prototype.close = function (value) {
    if (arguments.length > 0) this.returnValue = String(value);
    this.open = false;
    this.removeAttribute('open');
    this.dispatchEvent(new w.Event('close'));
  };

  const alerts = [];
  w.alert = (msg) => alerts.push(String(msg));

  const row = {
    src: VIDEO_SRC,
    title: 'test clip',
    poster: '',
    dur: 12,
    size: 1024 * 1024,
    who: PHANTOM_ADDR,
    __txSignature: VIDEO_SIG,
    __blockTime: Math.floor(Date.now() / 1000) - 60,
  };

  const apiCalls = { readLikes: [], setLike: [], readMyVideos: [], deriveBurner: [], postComment: [] };
  const likesByWallet = {
    [PHANTOM_ADDR]: [VIDEO_SRC],
    [SOLFLARE_ADDR]: [],
  };
  let likeTotal = 1;

  w.iqCodeinChains = {
    solana: {
      getWallets: () => wallets.listWallets().map(({ id, name, icon, provider }) => ({
        id,
        name,
        icon,
        selected: provider === wallets.getWalletProvider(),
      })),
      getWalletProvider: wallets.getWalletProvider,
      disconnectWallet: wallets.disconnectWallet,
      connectWallet: (opts) => wallets.connectWallet(opts),
      hasOwnRpc: () => false,
      connect: () => ({ getBalance: async () => 10_000_000 }),
      readVideos: async () => ({ rows: [row], nextCursor: null }),
      readVideo: async () => row,
      readMyVideos: async (pubkey) => {
        apiCalls.readMyVideos.push(pubkey);
        return { rows: pubkey === PHANTOM_ADDR ? [row] : [], nextCursor: null };
      },
      readProfile: async () => ({ name: null, picture: null }),
      readLikes: async (srcs, wallet) => {
        apiCalls.readLikes.push({ srcs, wallet });
        const liked = wallet ? (likesByWallet[wallet] || []).filter((s) => srcs.includes(s)) : [];
        return { likes: { [VIDEO_SRC]: likeTotal }, liked };
      },
      setLike: async (src, on, wallet, signBytes) => {
        await signBytes(new Uint8Array([1, 2, 3]));
        apiCalls.setLike.push({ src, on, wallet });
        const list = likesByWallet[wallet] || (likesByWallet[wallet] = []);
        if (on && !list.includes(src)) { list.push(src); likeTotal++; }
        if (!on && list.includes(src)) { list.splice(list.indexOf(src), 1); likeTotal--; }
        return { likes: likeTotal, liked: on };
      },
      readComments: async () => ({ rows: [], nextCursor: null }),
      postComment: async (args) => {
        apiCalls.postComment.push(args);
        return { sig: '3'.repeat(88), row: { video: args.src, body: args.body, parent: args.parent, who: args.wallet.publicKey.toBase58() } };
      },
      deriveBurner: async (signMessage) => {
        await signMessage(new Uint8Array([4, 5, 6]));
        const id = apiCalls.deriveBurner.length + 1;
        apiCalls.deriveBurner.push(id);
        return { publicKey: 'burner-' + id };
      },
      watchUrl: (sig) => 'http://localhost/?menu=soltube&v=' + sig,
      mediaUrl: (src) => 'https://gateway.iqlabs.dev/media/' + src,
      profileUrl: (addr) => 'https://browser.iqlabs.dev/' + addr,
      solscanUrl: (sig) => 'https://solscan.io/tx/' + sig,
    },
  };

  w.$.code_in_v2 = {
    keep: () => async () => null,
    relTime: () => '1m',
  };
  w.$.ajax = ({ success }) => success(source('html/sections/soltube.html'));
  w.eval(source('js/sections/pages/soltube.js'));
  w.$.soltube.init();
  await flush(10);

  return { w, phantom, solflare, stored, alerts, apiCalls, row };
}

test('disconnectWallet clears auto-reconnect so 2+ wallets prompt CHOOSE_WALLET and walletId switches cleanly', async () => {
  const phantom = makeProvider('Phantom', PHANTOM_ADDR);
  const solflare = makeStandardWallet('Solflare', SOLFLARE_ADDR);
  const stored = { iq6900_solana_wallet: 'Phantom' };
  const { wallets } = await loadWalletsModule({ phantom, standard: [solflare], stored });

  assert.equal(await wallets.connectWallet({ onlyIfTrusted: true }), PHANTOM_ADDR);
  assert.equal(wallets.getWalletProvider(), phantom);

  wallets.disconnectWallet();
  assert.equal(wallets.getWalletProvider(), null);
  assert.equal(stored.iq6900_solana_wallet, 'disconnected');
  assert.equal(await wallets.connectWallet({ onlyIfTrusted: true }), null);
  await assert.rejects(wallets.connectWallet({}), /Choose a Solana wallet first\./);

  assert.equal(await wallets.connectWallet({ walletId: 'Solflare' }), SOLFLARE_ADDR);
  assert.equal(stored.iq6900_solana_wallet, 'Solflare');
  assert.equal(wallets.getWalletProvider().name, 'Solflare');
});

test('SolTube header shows connected wallet and switching via wallet picker updates UI, likes and storage', async (t) => {
  const stored = { iq6900_solana_wallet: 'Phantom' };
  const { w, alerts } = await mountSoltube(t, { stored });
  const $ = w.$;

  assert.equal($('#stb_wallet_btn').text(), '[ Phan...1111 ]');
  assert.equal($('#stb_grid [data-likes]').hasClass('on'), true);

  $('#stb_wallet_btn').trigger('click');
  await flush();

  const dialog = w.document.getElementById('stb_wallet');
  assert.equal(dialog.open, true);
  assert.equal($('#stb_wallet_drop').hasClass('hide'), false);
  const labels = $('#stb_wallets button').map((_, el) => $(el).text()).get();
  assert.deepEqual(labels, ['Phantom · connected', 'Solflare']);

  $('#stb_wallets button').eq(1).trigger('click');
  await flush(10);

  assert.equal(dialog.open, false);
  assert.equal($('#stb_wallet_btn').text(), '[ Solf...2222 ]');
  assert.equal(stored.iq6900_solana_wallet, 'Solflare');
  assert.equal($('#stb_grid [data-likes]').hasClass('on'), false);
  assert.deepEqual(alerts, []);
});

test('SolTube disconnect clears wallet state so clicking Like opens the picker instead of trapping on stale Phantom', async (t) => {
  const stored = { iq6900_solana_wallet: 'Phantom' };
  const { w, alerts, apiCalls } = await mountSoltube(t, { stored });
  const $ = w.$;

  assert.equal($('#stb_wallet_btn').text(), '[ Phan...1111 ]');
  $('#stb_wallet_btn').trigger('click');
  await flush();
  $('#stb_wallet_drop').trigger('click');
  await flush();

  assert.equal(w.document.getElementById('stb_wallet').open, false);
  assert.equal($('#stb_wallet_btn').text(), '[ Connect Wallet ]');
  assert.equal(stored.iq6900_solana_wallet, 'disconnected');
  assert.equal($('#stb_grid [data-likes]').hasClass('on'), false);

  // Open the video and click Like: with 2 wallets and disconnected state, wallet picker must open.
  $('#stb_grid .card .title').first().trigger('click');
  await flush(10);
  assert.equal($('#stb_token').hasClass('hide'), true);

  $('#stb_like').trigger('click');
  await flush();

  const dialog = w.document.getElementById('stb_wallet');
  assert.equal(dialog.open, true);
  assert.equal($('#stb_wallet_drop').hasClass('hide'), true);
  assert.deepEqual($('#stb_wallets button').map((_, el) => $(el).text()).get(), ['Phantom', 'Solflare']);

  $('#stb_wallets button').eq(1).trigger('click');
  await flush(10);

  assert.equal(apiCalls.setLike.length, 1);
  assert.equal(apiCalls.setLike[0].wallet, SOLFLARE_ADDR);
  assert.equal(apiCalls.setLike[0].on, true);
  assert.equal($('#stb_wallet_btn').text(), '[ Solf...2222 ]');
  assert.equal($('#stb_like').hasClass('on'), true);
  assert.equal(stored.iq6900_solana_wallet, 'Solflare');
  assert.deepEqual(alerts, []);
});

test('clicking Connect Wallet with 2 wallets opens picker even when stale Phantom fails silent restore', async (t) => {
  const stored = { iq6900_solana_wallet: 'Phantom' };
  const { w, alerts } = await mountSoltube(t, { stored, phantomOpts: { untrusted: true, rejectConnect: true } });
  const $ = w.$;

  assert.equal($('#stb_wallet_btn').text(), '[ Connect Wallet ]');
  $('#stb_wallet_btn').trigger('click');
  await flush();

  assert.equal(w.document.getElementById('stb_wallet').open, true);
  assert.equal($('#stb_wallet_drop').hasClass('hide'), true);
  $('#stb_wallets button').eq(1).trigger('click');
  await flush(10);

  assert.equal($('#stb_wallet_btn').text(), '[ Solf...2222 ]');
  assert.equal(stored.iq6900_solana_wallet, 'Solflare');
  assert.deepEqual(alerts, []);
});

test('my videos tab refreshes on wallet switch and clears on disconnect', async (t) => {
  const stored = { iq6900_solana_wallet: 'Phantom' };
  const { w, apiCalls } = await mountSoltube(t, { stored });
  const $ = w.$;

  $('#stb_tab_mine').trigger('click');
  await flush(10);
  assert.deepEqual(apiCalls.readMyVideos, [PHANTOM_ADDR]);
  assert.equal($('#stb_grid .card').length, 1);

  $('#stb_wallet_btn').trigger('click');
  await flush();
  $('#stb_wallets button').eq(1).trigger('click');
  await flush(10);
  assert.deepEqual(apiCalls.readMyVideos, [PHANTOM_ADDR, SOLFLARE_ADDR]);
  assert.equal($('#stb_grid .card').length, 0);
  assert.equal($('#stb_status_text').text(), 'you have no videos yet.');

  $('#stb_wallet_btn').trigger('click');
  await flush();
  $('#stb_wallet_drop').trigger('click');
  await flush(10);
  assert.deepEqual(apiCalls.readMyVideos, [PHANTOM_ADDR, SOLFLARE_ADDR]);
  assert.equal($('#stb_status_text').text(), 'connect a wallet to see your videos.');
});

test('single-wallet user connects directly when signed out and can open picker to disconnect', async (t) => {
  const stored = {};
  const { w, alerts } = await mountSoltube(t, { stored, singleWallet: true, phantomOpts: { untrusted: true } });
  const $ = w.$;

  assert.equal($('#stb_wallet_btn').text(), '[ Connect Wallet ]');
  $('#stb_wallet_btn').trigger('click');
  await flush(10);

  assert.equal(w.document.getElementById('stb_wallet').open, false);
  assert.equal($('#stb_wallet_btn').text(), '[ Phan...1111 ]');

  $('#stb_wallet_btn').trigger('click');
  await flush();
  assert.equal(w.document.getElementById('stb_wallet').open, true);
  assert.equal($('#stb_wallet_drop').hasClass('hide'), false);
  assert.deepEqual($('#stb_wallets button').map((_, el) => $(el).text()).get(), ['Phantom · connected']);

  $('#stb_wallet_drop').trigger('click');
  await flush();
  assert.equal($('#stb_wallet_btn').text(), '[ Connect Wallet ]');
  assert.deepEqual(alerts, []);
});

test('switching wallets clears cached burner so comments derive a fresh burner for the new wallet', async (t) => {
  const stored = { iq6900_solana_wallet: 'Phantom' };
  const { w, apiCalls } = await mountSoltube(t, { stored });
  const $ = w.$;

  $('#stb_grid .card .title').first().trigger('click');
  await flush(10);
  $('#stb_c_body').val('first comment');
  $('#stb_c_post').trigger('click');
  await flush(10);
  assert.deepEqual(apiCalls.deriveBurner, [1]);

  $('#stb_c_body').val('second comment same wallet');
  $('#stb_c_post').trigger('click');
  await flush(10);
  assert.deepEqual(apiCalls.deriveBurner, [1]);

  $('#stb_wallet_btn').trigger('click');
  await flush();
  $('#stb_wallets button').eq(1).trigger('click');
  await flush(10);

  $('#stb_c_body').val('third comment new wallet');
  $('#stb_c_post').trigger('click');
  await flush(10);
  assert.deepEqual(apiCalls.deriveBurner, [1, 2]);
  assert.equal(apiCalls.postComment[2].wallet.publicKey.toBase58(), SOLFLARE_ADDR);
});
