const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

async function loadVideoCompress({ sourceAudioTracks = 1, supportedAudioCodecs = ['aac', 'opus'], videoValid = true } = {}) {
  const initCalls = [];
  let executed = 0;
  let outputsCreated = 0;

  const audioTrack = { isAudioTrack: () => true, isVideoTrack: () => false };
  const videoTrack = { isAudioTrack: () => false, isVideoTrack: () => true, displayHeight: 720 };

  class Input {
    constructor(opts) { this.opts = opts; }
    async getAudioTracks() { return Array.from({ length: sourceAudioTracks }, () => audioTrack); }
  }
  class Output {
    constructor(opts) {
      this.id = ++outputsCreated;
      this.opts = opts;
      this.target = opts.target;
    }
  }
  class BlobSource { constructor(file) { this.file = file; } }
  class BufferTarget { constructor() { this.buffer = new Uint8Array([1, 2, 3, 4]).buffer; } }
  class Mp4OutputFormat { constructor(opts) { this.opts = opts; } }
  class WebMOutputFormat { constructor(opts) { this.opts = opts; } }

  const Conversion = {
    async init(opts) {
      initCalls.push({ outputId: opts.output.id, audio: opts.audio, video: opts.video(videoTrack) });
      const utilizedTracks = [];
      const discardedTracks = [];
      if (videoValid) {
        utilizedTracks.push(videoTrack);
      } else {
        discardedTracks.push({ track: videoTrack, reason: 'no_encodable_target_codec' });
      }
      if (sourceAudioTracks > 0) {
        if (supportedAudioCodecs.includes(opts.audio.codec)) {
          utilizedTracks.push(audioTrack);
        } else {
          discardedTracks.push({ track: audioTrack, reason: 'no_encodable_target_codec' });
        }
      }
      return {
        isValid: utilizedTracks.length > 0,
        utilizedTracks,
        discardedTracks,
        onProgress: null,
        async execute() {
          executed += 1;
          if (this.onProgress) this.onProgress(1);
        },
      };
    },
  };

  const context = vm.createContext({ Uint8Array });
  const exportsObj = { Input, Output, Conversion, BlobSource, BufferTarget, Mp4OutputFormat, WebMOutputFormat, ALL_FORMATS: [] };
  const makeMediabunny = () => new vm.SyntheticModule(Object.keys(exportsObj), function () {
    for (const [k, v] of Object.entries(exportsObj)) this.setExport(k, v);
  }, { context });
  const mod = new vm.SourceTextModule(
    fs.readFileSync(path.resolve(__dirname, '../assets/js/codein/video_compress.js'), 'utf8'),
    {
      context,
      importModuleDynamically: async (specifier) => {
        assert.equal(specifier, 'mediabunny');
        const synth = makeMediabunny();
        await synth.link(() => { throw new Error('unexpected nested import'); });
        await synth.evaluate();
        return synth;
      },
    }
  );
  await mod.link((name) => {
    assert.equal(name, 'mediabunny');
    return makeMediabunny();
  });
  await mod.evaluate();
  return { mod: mod.namespace, initCalls, getExecuted: () => executed };
}

test('source with audio + AAC available keeps AAC audio in one pass', async () => {
  const { mod, initCalls, getExecuted } = await loadVideoCompress({
    sourceAudioTracks: 1,
    supportedAudioCodecs: ['aac', 'opus'],
  });
  let progress = 0;
  const out = await mod.compressVideo({}, mod.VIDEO_PRESETS['480p'], (p) => { progress = p; });
  assert.equal(out.mime, 'video/mp4');
  assert.equal(out.bytes.length, 4);
  assert.equal(progress, 1);
  assert.equal(getExecuted(), 1);
  assert.equal(initCalls.length, 1);
  assert.deepEqual({ ...initCalls[0].audio }, { codec: 'aac', numberOfChannels: 1, bitrate: mod.AUDIO_BITRATE });
});

test('source with audio + AAC unavailable falls back to Opus with a fresh Output', async () => {
  const { mod, initCalls, getExecuted } = await loadVideoCompress({
    sourceAudioTracks: 1,
    supportedAudioCodecs: ['opus'],
  });
  const out = await mod.compressVideo({}, mod.VIDEO_PRESETS['480p']);
  assert.equal(out.mime, 'video/mp4');
  assert.equal(getExecuted(), 1);
  assert.equal(initCalls.length, 2);
  assert.equal(initCalls[0].audio.codec, 'aac');
  assert.equal(initCalls[1].audio.codec, 'opus');
  assert.notEqual(initCalls[0].outputId, initCalls[1].outputId);
});

test('source with audio + all audio codecs rejected throws instead of returning silent mp4', async () => {
  const { mod, initCalls, getExecuted } = await loadVideoCompress({
    sourceAudioTracks: 1,
    supportedAudioCodecs: [],
  });
  await assert.rejects(
    mod.compressVideo({}, mod.VIDEO_PRESETS['480p']),
    /Could not preserve audio in this browser \(no_encodable_target_codec\)/
  );
  assert.equal(initCalls.length, 2);
  assert.equal(getExecuted(), 0);
});

test('source with no audio tracks succeeds with video-only mp4', async () => {
  const { mod, initCalls, getExecuted } = await loadVideoCompress({
    sourceAudioTracks: 0,
    supportedAudioCodecs: [],
  });
  const out = await mod.compressVideo({}, mod.VIDEO_PRESETS['480p']);
  assert.equal(out.mime, 'video/mp4');
  assert.equal(initCalls.length, 1);
  assert.equal(getExecuted(), 1);
});

test('unconvertible video throws the conversion error', async () => {
  const { mod, getExecuted } = await loadVideoCompress({
    sourceAudioTracks: 0,
    supportedAudioCodecs: [],
    videoValid: false,
  });
  await assert.rejects(
    mod.compressVideo({}, mod.VIDEO_PRESETS['480p']),
    /this video cannot be converted in this browser: no_encodable_target_codec/
  );
  assert.equal(getExecuted(), 0);
});
