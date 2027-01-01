const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');
const createJQuery = require('jquery');

const VIDEO_COMPRESS_PATH = path.resolve(__dirname, '../assets/js/codein/video_compress.js');
const SOLTUBE_JS_PATH = path.resolve(__dirname, '../assets/js/sections/pages/soltube.js');
const SOLTUBE_HTML_PATH = path.resolve(__dirname, '../assets/html/sections/soltube.html');

// Helper: construct an ISOBMFF box (32-bit size, 64-bit extended size, or size=0 EOF).
function makeBox(type, payloadSize, mode = 'normal') {
  const is64 = mode === 'ext64';
  const headerSize = is64 ? 16 : 8;
  const total = headerSize + payloadSize;
  const buf = new Uint8Array(total);
  const view = new DataView(buf.buffer);
  if (mode === 'eof') {
    view.setUint32(0, 0, false);
  } else if (is64) {
    view.setUint32(0, 1, false);
    view.setUint32(8, Math.floor(total / 4294967296), false);
    view.setUint32(12, total >>> 0, false);
  } else {
    view.setUint32(0, total, false);
  }
  for (let i = 0; i < 4; i++) buf[4 + i] = type.charCodeAt(i);
  return buf;
}

function concatBytes(...chunks) {
  const len = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(len);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return out;
}

function makeFakeFile(bytes, { name = 'clip.mp4', type = 'video/mp4', size = bytes.length } = {}) {
  return {
    name,
    type,
    size,
    slice(start = 0, end = bytes.length) {
      const part = bytes.subarray(start, Math.min(end, bytes.length));
      return { arrayBuffer: async () => part.buffer.slice(part.byteOffset, part.byteOffset + part.byteLength) };
    },
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  };
}

async function loadVideoCompress({ mediabunnyMock = null } = {}) {
  let mediabunnyLoads = 0;
  const context = vm.createContext({
    console,
    Uint8Array,
    DataView,
    ArrayBuffer,
    TextEncoder,
    Blob,
    Set,
    Math,
    Number,
    String,
    Boolean,
    Error,
    Promise,
  });
  const mod = new vm.SourceTextModule(fs.readFileSync(VIDEO_COMPRESS_PATH, 'utf8'), {
    context,
    importModuleDynamically: async (specifier) => {
      assert.equal(specifier, 'mediabunny');
      mediabunnyLoads++;
      assert.ok(mediabunnyMock, 'mediabunny should not have been imported in this test');
      const syn = new vm.SyntheticModule(Object.keys(mediabunnyMock), function () {
        for (const [k, v] of Object.entries(mediabunnyMock)) this.setExport(k, v);
      }, { context });
      await syn.link(() => { throw new Error('unexpected nested link'); });
      await syn.evaluate();
      return syn;
    },
  });
  await mod.link(() => { throw new Error('video_compress.js must have no static imports'); });
  await mod.evaluate();
  return { ...mod.namespace, getMediabunnyLoads: () => mediabunnyLoads };
}

async function loadCostBudget() {
  const context = vm.createContext({ console, TextEncoder, crypto: globalThis.crypto, localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} } });
  const source = (name) => new vm.SourceTextModule(fs.readFileSync(path.resolve(__dirname, '../assets/js/codein', name), 'utf8'), { context });
  const imports = {
    '@iqlabs-official/solana-sdk': {
      contract: { PROGRAM_ID: 'iq', getCodeAccountPda: () => 'c', getUserInventoryPda: () => 'i', getUserPda: () => 's' },
      constants: { CODE_ACCOUNT_SPACE: 4215, USER_INVENTORY_SPACE: 4213 },
      getSenderUrl: () => '',
      writer: { codeIn: async () => 'sig' },
    },
    './feed.js?v=2': { soltubeSeed: 'seed', commentsSeed: 'comments-seed', commentAnchor: (src) => 'anchor:' + src },
    './inscribe.js?v=15': { topUp: async () => {}, sweep: async () => 0, writeFeedRow: async () => 'row' },
  };
  const mod = source('soltube.js');
  await mod.link((name) => {
    if (name === './cost.js?v=10') return source('cost.js');
    const vals = imports[name];
    return new vm.SyntheticModule(Object.keys(vals), function () {
      for (const [k, v] of Object.entries(vals)) this.setExport(k, v);
    }, { context });
  });
  await mod.evaluate();
  return mod.namespace;
}

// ---- MP4 faststart box detection ----

test('inspectMp4FastStart detects moov-before-mdat (faststart) and mdat-before-moov (needs remux)', async () => {
  const { inspectMp4FastStartBytes, inspectMp4FastStart } = await loadVideoCompress();

  const fastMp4 = concatBytes(makeBox('ftyp', 16), makeBox('free', 8), makeBox('moov', 64), makeBox('mdat', 256));
  const fastRes = inspectMp4FastStartBytes(fastMp4);
  assert.equal(fastRes.isMp4, true);
  assert.equal(fastRes.fastStart, true);
  assert.equal(fastRes.needsRemux, false);
  assert.ok(fastRes.moovOffset < fastRes.mdatOffset);

  const slowMp4 = concatBytes(makeBox('ftyp', 16), makeBox('mdat', 256), makeBox('moov', 64));
  const slowRes = await inspectMp4FastStart(makeFakeFile(slowMp4));
  assert.equal(slowRes.isMp4, true);
  assert.equal(slowRes.fastStart, false);
  assert.equal(slowRes.needsRemux, true);
  assert.ok(slowRes.moovOffset > slowRes.mdatOffset);

  // 64-bit extended size box before moov
  const ext64Mp4 = concatBytes(makeBox('ftyp', 12), makeBox('mdat', 128, 'ext64'), makeBox('moov', 32));
  const extRes = await inspectMp4FastStart(makeFakeFile(ext64Mp4));
  assert.equal(extRes.fastStart, false);
  assert.equal(extRes.needsRemux, true);

  // size=0 box running to EOF
  const eofMp4 = concatBytes(makeBox('ftyp', 12), makeBox('moov', 24), makeBox('mdat', 80, 'eof'));
  const eofRes = inspectMp4FastStartBytes(eofMp4);
  assert.equal(eofRes.fastStart, true);
  assert.equal(eofRes.needsRemux, false);

  // Non-MP4 bytes (WebM EBML header)
  const webmBytes = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d, 0, 0, 0, 0]);
  const nonMp4 = inspectMp4FastStartBytes(webmBytes);
  assert.equal(nonMp4.isMp4, false);
  assert.equal(nonMp4.fastStart, false);
  assert.equal(nonMp4.needsRemux, false);
});

test('detectVideoMime accepts mp4/webm and rejects mkv/mov', async () => {
  const { detectVideoMime } = await loadVideoCompress();
  const mp4 = concatBytes(makeBox('ftyp', 12), makeBox('moov', 16));
  mp4.set([0x69, 0x73, 0x6f, 0x6d], 8); // isom
  assert.equal(await detectVideoMime(makeFakeFile(mp4, { name: 'clip', type: '' })), 'video/mp4');

  const webm = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x00, 0x00, 0x00, 0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d, 0x00]);
  assert.equal(await detectVideoMime(makeFakeFile(webm, { name: 'clip.webm', type: 'video/webm;codecs=vp9,opus' })), 'video/webm');

  const mkv = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x00, 0x00, 0x00, 0x42, 0x82, 0x88, 0x6d, 0x61, 0x74, 0x72, 0x6f, 0x73, 0x6b, 0x61]);
  assert.equal(await detectVideoMime(makeFakeFile(mkv, { name: 'clip.mkv', type: 'video/x-matroska' })), null);

  const mov = makeBox('ftyp', 12);
  mov.set([0x71, 0x74, 0x20, 0x20], 8); // "qt  "
  assert.equal(await detectVideoMime(makeFakeFile(mov, { name: 'clip.mov', type: 'video/quicktime' })), null);
});

// ---- Preset estimation, auto-select, and Ultra detection ----

test('preset byte estimation and auto-select ORIGINAL when smaller than 480p estimate', async () => {
  const { VIDEO_PRESETS, MAX_MEDIA_BYTES, estimatePresetBytes, dataUrlByteLength, chooseDefaultPreset } = await loadVideoCompress();

  // 143s pre-compressed 2.96 MB file vs ~11.6 MB 480p estimate
  const est240 = estimatePresetBytes(VIDEO_PRESETS['240p'], 143);
  const est360 = estimatePresetBytes(VIDEO_PRESETS['360p'], 143);
  const est480 = estimatePresetBytes(VIDEO_PRESETS['480p'], 143);
  assert.equal(est240, Math.ceil((200000 + 48000) * 143 / 8));
  assert.equal(est360, Math.ceil((350000 + 48000) * 143 / 8));
  assert.equal(est480, Math.ceil((600000 + 48000) * 143 / 8));
  assert.ok(est480 / est240 > 2.5);
  assert.equal(estimatePresetBytes({ id: 'original' }, 143, 2959388), 2959388);

  // data URL byte length exact for mp4 vs webm
  assert.equal(dataUrlByteLength(300, 'video/mp4'), 22 + 400);
  assert.equal(dataUrlByteLength(300, 'video/webm'), 23 + 400);

  // Auto-select ORIGINAL if smaller than 480p estimate and eligible
  assert.equal(chooseDefaultPreset({ fileSize: 2959388, durationSeconds: 143, originalEligible: true }), 'original');
  // Do NOT select ORIGINAL if larger than 480p estimate
  assert.equal(chooseDefaultPreset({ fileSize: 20000000, durationSeconds: 143, originalEligible: true }), '480p');
  // Do NOT select ORIGINAL if ineligible (e.g. .mov or >100 MiB)
  assert.equal(chooseDefaultPreset({ fileSize: 2959388, durationSeconds: 143, originalEligible: false }), '480p');
  assert.equal(chooseDefaultPreset({ fileSize: MAX_MEDIA_BYTES + 1, durationSeconds: 60, originalEligible: true }), '480p');
  // Very long video where 480p and 360p exceed 100 MiB falls down to 240p
  assert.equal(chooseDefaultPreset({ fileSize: MAX_MEDIA_BYTES + 100, durationSeconds: 2400, originalEligible: false }), '240p');
});

test('detectUltraPreset prefers AV1+Opus, falls back to VP9+Opus, and returns null when unsupported', async () => {
  const { detectUltraPreset } = await loadVideoCompress();

  const av1Env = {
    AudioEncoder: { isConfigSupported: async ({ codec }) => ({ supported: codec === 'opus' }) },
    VideoEncoder: { isConfigSupported: async ({ codec }) => ({ supported: codec.startsWith('av01') || codec.startsWith('vp09') }) },
  };
  const av1 = await detectUltraPreset(av1Env);
  assert.equal(av1.codec, 'av1');
  assert.equal(av1.audioCodec, 'opus');
  assert.equal(av1.mime, 'video/webm');
  assert.match(av1.compatNote, /safari/i);

  const vp9Env = {
    AudioEncoder: { isConfigSupported: async ({ codec }) => ({ supported: codec === 'opus' }) },
    VideoEncoder: { isConfigSupported: async ({ codec }) => ({ supported: codec.startsWith('vp09') }) },
  };
  const vp9 = await detectUltraPreset(vp9Env);
  assert.equal(vp9.codec, 'vp9');
  assert.equal(vp9.mime, 'video/webm');

  const noAudioEnv = {
    AudioEncoder: { isConfigSupported: async () => ({ supported: false }) },
    VideoEncoder: { isConfigSupported: async () => ({ supported: true }) },
  };
  assert.equal(await detectUltraPreset(noAudioEnv), null);
  assert.equal(await detectUltraPreset({}), null);
});

// ---- ORIGINAL pass-through, lossless remux, fallback, and 100 MiB guard ----

test('prepareVideo passes faststart MP4 and WebM through untouched without loading mediabunny', async () => {
  const mod = await loadVideoCompress();
  const fastMp4 = concatBytes(makeBox('ftyp', 12), makeBox('moov', 32), makeBox('mdat', 64));
  fastMp4.set([0x69, 0x73, 0x6f, 0x6d], 8);
  const mp4Out = await mod.prepareVideo(makeFakeFile(fastMp4, { name: 'fast.mp4', type: 'video/mp4' }), { id: 'original' });
  assert.equal(mp4Out.mode, 'passthrough');
  assert.equal(mp4Out.mime, 'video/mp4');
  assert.deepEqual(Array.from(mp4Out.bytes), Array.from(fastMp4));
  assert.equal(mod.getMediabunnyLoads(), 0, 'faststart MP4 must never load mediabunny');

  const webm = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x00, 0x00, 0x00, 0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d, 0x99]);
  const webmOut = await mod.prepareVideo(makeFakeFile(webm, { name: 'clip.webm', type: 'video/webm' }), { id: 'original' });
  assert.equal(webmOut.mode, 'passthrough');
  assert.equal(webmOut.mime, 'video/webm');
  assert.deepEqual(Array.from(webmOut.bytes), Array.from(webm));
  assert.equal(mod.getMediabunnyLoads(), 0, 'WebM pass-through must never load mediabunny');

  // 100 MiB guard blocks before mediabunny or arrayBuffer
  const huge = makeFakeFile(fastMp4, { name: 'huge.mp4', type: 'video/mp4', size: mod.MAX_MEDIA_BYTES + 1 });
  await assert.rejects(mod.prepareVideo(huge, { id: 'original' }), /100 MiB/);
  assert.equal(mod.getMediabunnyLoads(), 0);
});

test('prepareVideo losslessly remuxes non-faststart MP4 and falls back cleanly if copy is rejected', async () => {
  const initCalls = [];
  const remuxBytes = new Uint8Array([0, 0, 0, 12, 102, 116, 121, 112, 105, 115, 111, 109]);
  let forceDiscard = false;
  const mediabunnyMock = {
    ALL_FORMATS: ['all'],
    BlobSource: class { constructor(f) { this.f = f; } },
    Input: class { constructor(o) { this.o = o; } async getAudioTracks() { return []; } },
    BufferTarget: class { constructor() { this.buffer = remuxBytes.buffer; } },
    Mp4OutputFormat: class { constructor(o) { this.o = o; } },
    WebMOutputFormat: class { constructor(o) { this.o = o; } },
    Output: class { constructor(o) { this.format = o.format; this.target = o.target; } },
    Conversion: {
      init: async (opts) => {
        initCalls.push(opts);
        return {
          isValid: true,
          discardedTracks: forceDiscard ? [{ reason: 'cannot_copy' }] : [],
          execute: async () => {},
        };
      },
    },
  };
  const mod = await loadVideoCompress({ mediabunnyMock });
  const slowMp4 = concatBytes(makeBox('ftyp', 12), makeBox('mdat', 64), makeBox('moov', 32));
  slowMp4.set([0x69, 0x73, 0x6f, 0x6d], 8);

  const remuxed = await mod.prepareVideo(makeFakeFile(slowMp4), { id: 'original' });
  assert.equal(remuxed.mode, 'remux');
  assert.equal(remuxed.mime, 'video/mp4');
  assert.deepEqual(Array.from(remuxed.bytes), Array.from(remuxBytes));
  assert.deepEqual({ ...initCalls[0].copy }, { mode: 'forced' });
  assert.equal(initCalls[0].output.format.o.fastStart, 'in-memory');
  assert.equal(initCalls[0].video, undefined, 'lossless remux must not set video transcode options');
  assert.equal(initCalls[0].audio, undefined, 'lossless remux must not set audio transcode options');

  // Fallback when mediabunny cannot copy a track losslessly
  forceDiscard = true;
  const fallback = await mod.prepareVideo(makeFakeFile(slowMp4), { id: 'original' });
  assert.equal(fallback.mode, 'passthrough-fallback');
  assert.deepEqual(Array.from(fallback.bytes), Array.from(slowMp4));
  assert.match(fallback.note, /moov/i);

  // Ultra WebM transcode uses WebMOutputFormat and Opus 48kHz
  forceDiscard = false;
  const ultraOut = await mod.prepareVideo(makeFakeFile(slowMp4), mod.ULTRA_CANDIDATES[0]);
  assert.equal(ultraOut.mode, 'transcode');
  assert.equal(ultraOut.mime, 'video/webm');
  const lastCall = initCalls[initCalls.length - 1];
  assert.equal(lastCall.audio.codec, 'opus');
  assert.equal(lastCall.audio.sampleRate, 48000);
  assert.equal(lastCall.video({ displayHeight: 720 }).codec, 'av1');
});

// ---- SolTube page UI integration (auto-select, 100 MiB guard, preset re-selection invalidation) ----

async function mountSolTubeUi(t, { ultra = null, prepareStub, quoteStub } = {}) {
  const html = fs.readFileSync(SOLTUBE_HTML_PATH, 'utf8');
  const script = fs.readFileSync(SOLTUBE_JS_PATH, 'utf8');
  const dom = new JSDOM('<!doctype html><html><body><section id="main_section"></section></body></html>', {
    url: 'https://iqlabs.dev/?menu=soltube',
    runScripts: 'outside-only',
  });
  t.after(() => dom.window.close());
  const { window } = dom;
  const $ = createJQuery(window);
  window.$ = window.jQuery = $;
  window.matchMedia = () => ({ matches: false });
  window.URL.createObjectURL = () => 'blob:mock';
  window.URL.revokeObjectURL = () => {};
  window.alert = () => {};
  window.confirm = () => true;
  window.TextEncoder = TextEncoder;
  window.Blob = Blob;
  window.FileReader = class {
    readAsDataURL(blob) {
      blob.arrayBuffer().then((buf) => {
        const b64 = Buffer.from(buf).toString('base64');
        this.result = `data:${blob.type || 'application/octet-stream'};base64,${b64}`;
        this.onload();
      });
    }
  };
  // jsdom does not implement indexedDB; stub a harmless failing open so offerResume() settles cleanly
  window.indexedDB = { open: () => { const req = {}; queueMicrotask(() => req.onerror && req.onerror()); return req; } };
  // jsdom <dialog> polyfill
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  window.HTMLDialogElement.prototype.close = function () { this.open = false; };
  // Minimal canvas 2d stub for poster capture
  window.HTMLCanvasElement.prototype.getContext = () => ({
    drawImage: () => {},
    getImageData: () => ({ data: new Uint8ClampedArray(16), width: 2, height: 2 }),
  });
  // Intercept $.ajax to serve local soltube.html synchronously
  $.ajax = ({ success }) => { success(html); };
  $.code_in_v2 = { relTime: () => '1m' };

  const videoMod = await loadVideoCompress();
  const { videoBudget } = await loadCostBudget();
  const toolProxy = {
    ...videoMod,
    detectUltraPreset: async () => ultra,
  };

  window.iqCodeinChains = {
    solana: {
      readVideos: async () => ({ rows: [], nextCursor: null }),
      connectWallet: async ({ onlyIfTrusted } = {}) => (onlyIfTrusted ? null : '11111111111111111111111111111111111111111111'),
      getWalletProvider: () => ({
        publicKey: { toBase58: () => '11111111111111111111111111111111111111111111' },
        signMessage: async () => new Uint8Array(64),
        signTransaction: async (tx) => tx,
      }),
      deriveBurner: async () => ({ publicKey: 'burner' }),
      connect: () => ({}),
      hasOwnRpc: () => false,
      compressImage: async () => ({ bytes: new Uint8Array([1, 2, 3, 4]), mime: 'image/webp' }),
      videoTool: async () => toolProxy,
      videoBudget,
      prepareVideo: prepareStub || (async (file, preset) => ({ bytes: new Uint8Array(1024), mime: preset.mime || 'video/mp4', mode: preset.id === 'original' ? 'passthrough' : 'transcode', note: preset.compatNote || null })),
      quoteVideo: quoteStub || (async ({ video, card }) => videoBudget(video.length, JSON.stringify(card).length + 140, 0)),
    },
  };

  // Evaluate soltube.js in jsdom's window context (with jQuery global)
  $.code_in_v2 = { keep: () => async () => null };
  window.eval(script);
  $.soltube.init();

  async function pickMockFile(file, { duration = 143, videoWidth = 640, videoHeight = 360 } = {}) {
    const origCreate = window.document.createElement.bind(window.document);
    let createdProbe = null;
    window.document.createElement = (tag, opts) => {
      const el = origCreate(tag, opts);
      if (String(tag).toLowerCase() === 'video') {
        createdProbe = el;
        Object.defineProperty(el, 'duration', { value: duration, configurable: true });
        Object.defineProperty(el, 'videoWidth', { value: videoWidth, configurable: true });
        Object.defineProperty(el, 'videoHeight', { value: videoHeight, configurable: true });
      }
      return el;
    };
    const input = window.document.getElementById('stb_file');
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    $(input).trigger('change');
    window.document.createElement = origCreate;
    assert.ok(createdProbe, 'video probe element should be created');
    createdProbe.onloadedmetadata();
    await createdProbe.onseeked();
  }

  return { dom, window, $, pickMockFile, videoMod };
}

test('UI auto-selects ORIGINAL, updates estimates, and invalidates cached video when switching preset after Step 2', async (t) => {
  const prepareCalls = [];
  const quoteCalls = [];
  const { ULTRA_CANDIDATES } = await loadVideoCompress();
  const { $, pickMockFile } = await mountSolTubeUi(t, {
    ultra: ULTRA_CANDIDATES[0],
    prepareStub: async (file, preset) => {
      prepareCalls.push(preset.id);
      const size = preset.id === 'original' ? 2959388 : preset.id === '240p' ? 4400000 : 11500000;
      return { bytes: new Uint8Array(Math.min(size, 4096)), mime: preset.mime || 'video/mp4', mode: preset.id === 'original' ? 'passthrough' : 'transcode', note: preset.compatNote || null };
    },
    quoteStub: async ({ video, card }) => {
      quoteCalls.push({ size: card.size, res: card.res, videoPrefix: video.slice(0, 24) });
      return { chunks: card.res === 240 ? 1600 : 1097, network: 6000000, fee: 8000000, accountRent: 0, buffer: 10900000, total: 24900000, seconds: 60 };
    },
  });

  const fastMp4 = concatBytes(makeBox('ftyp', 12), makeBox('moov', 32), makeBox('mdat', 64));
  fastMp4.set([0x69, 0x73, 0x6f, 0x6d], 8);
  const file = makeFakeFile(fastMp4, { name: 'ken-carson.mp4', type: 'video/mp4', size: 2959388 });

  $('#stb_upload_open').trigger('click');
  await pickMockFile(file, { duration: 143, videoWidth: 640, videoHeight: 360 });

  // ORIGINAL should be auto-selected because 2.96 MB < 480p (~11.6 MB)
  assert.equal($('.preset.on').attr('data-preset'), 'original');
  assert.equal($('#stb_presets .preset').length, 5);
  assert.match($('.preset[data-preset="original"] .pstat').text(), /2\.8 MB.*1,097 ch.*SOL/);
  assert.match($('.preset[data-preset="240p"] .pstat').text(), /~4\.2 MB.*ch.*SOL/);
  assert.match($('.preset[data-preset="480p"] .pstat').text(), /~11\.0 MB.*ch.*SOL/);
  assert.match($('.preset[data-preset="ultra"] .pstat').text(), /~2\.6 MB.*ch.*SOL/);
  assert.equal($('#stb_price_go').prop('disabled'), false);

  // Step 1 title input is shown empty with filename placeholder and syncs with Step 2 title
  assert.equal($('#stb_name_box').hasClass('hide'), false);
  assert.equal($('#stb_name').val(), '');
  assert.equal($('#stb_name').attr('placeholder'), 'ken-carson');
  assert.equal($('#stb_title').val(), '');
  assert.equal($('#stb_title').attr('placeholder'), 'ken-carson');
  $('#stb_name').val('My Custom Title').trigger('input');
  assert.equal($('#stb_title').val(), 'My Custom Title');

  // Step 1 -> Step 2 with ORIGINAL preserves custom title
  $('#stb_price_go').trigger('click');
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(prepareCalls, ['original']);
  assert.equal(quoteCalls.length, 1);
  assert.equal($('section[data-step="price"]').hasClass('hide'), false);
  assert.match($('#stb_price_file').text(), /original/);
  assert.equal($('#stb_title').val(), 'My Custom Title');

  // Go back to Step 1, switch to 240p -> cached video must be invalidated and re-prepared, title preserved
  $('section[data-step="price"] [data-go="pick"]').first().trigger('click');
  $('.preset[data-preset="240p"]').trigger('click');
  assert.equal($('.preset.on').attr('data-preset'), '240p');

  $('#stb_price_go').trigger('click');
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(prepareCalls, ['original', '240p'], 'switching preset must invalidate cached video and re-prepare');
  assert.equal(quoteCalls.length, 2);
  assert.equal(quoteCalls[1].res, 240);
  assert.match($('#stb_price_file').text(), /240p/);
  assert.equal($('#stb_title').val(), 'My Custom Title');
  assert.equal($('#stb_name').val(), 'My Custom Title');

  // Switching to ULTRA shows honest Safari compatibility note
  $('section[data-step="price"] [data-go="pick"]').first().trigger('click');
  $('.preset[data-preset="ultra"]').trigger('click');
  assert.match($('#stb_preset_note').text(), /safari/i);
  assert.equal($('#stb_preset_note').hasClass('warn'), true);
});

test('UI disables ULTRA when browser lacks WebCodecs encode and blocks presets over 100 MiB before encoding', async (t) => {
  const { $, pickMockFile } = await mountSolTubeUi(t, { ultra: null });
  const fastMp4 = concatBytes(makeBox('ftyp', 12), makeBox('moov', 32), makeBox('mdat', 64));
  fastMp4.set([0x69, 0x73, 0x6f, 0x6d], 8);
  // 120 MiB raw file, 30 minutes (1800s): 480p ~145.8 MB (>100 MiB), 360p ~89.6 MB (<=100 MiB), 240p ~55.8 MB (<=100 MiB)
  const hugeFile = makeFakeFile(fastMp4, { name: 'long-set.mp4', type: 'video/mp4', size: 120 * 1024 * 1024 });

  $('#stb_upload_open').trigger('click');
  await pickMockFile(hugeFile, { duration: 1800, videoWidth: 1280, videoHeight: 720 });

  assert.equal($('.preset[data-preset="original"]').prop('disabled'), true);
  assert.equal($('.preset[data-preset="ultra"]').prop('disabled'), true);
  // Auto-selected 360p (largest <= 100 MiB)
  assert.equal($('.preset.on').attr('data-preset'), '360p');
  assert.equal($('#stb_price_go').prop('disabled'), false);

  // Clicking 480p (~139 MiB) warns and blocks SEE THE PRICE before encoding
  $('.preset[data-preset="480p"]').trigger('click');
  assert.equal($('#stb_price_go').prop('disabled'), true);
  assert.match($('#stb_pick_note').text(), /100 MiB/);
  assert.match($('#stb_pick_note').text(), /240p or ultra/i);

  // Switching to 240p re-enables SEE THE PRICE
  $('.preset[data-preset="240p"]').trigger('click');
  assert.equal($('#stb_price_go').prop('disabled'), false);
});
