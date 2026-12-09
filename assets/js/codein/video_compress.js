// video_compress.js - video preset estimation, faststart inspection, lossless
// pass-through/remux, and WebCodecs transcoding (via mediabunny) for SolTube.
// Bitrate decides the output size before encoding: (video + audio bitrate) * seconds / 8.
// mediabunny is loaded lazily so ORIGINAL pass-through skips the encoder bundle.

// Gateway /media/:id raw byte cap (100 MiB).
export const MAX_MEDIA_BYTES = 100 * 1024 * 1024;

// Mono: Chrome's AAC encoder intermittently fails ("Encoding error") on stereo
// at this bitrate (5 of 6 runs in testing); mono at 48 kbps, or stereo at
// 96 kbps and up, never did.
export const AUDIO_BITRATE = 48000;
// Prefer AAC for widest playback compatibility; fall back to Opus in MP4 on
// browsers without a WebCodecs AAC encoder (e.g. Firefox, Linux Chromium/Brave).
export const AUDIO_CODECS = ["aac", "opus"];
export const ULTRA_AUDIO_BITRATE = 32000;

export const VIDEO_PRESETS = {
  "240p": { id: "240p", label: "240p", tag: "saver · 200k h264", height: 240, bitrate: 200000, audioBitrate: AUDIO_BITRATE, codec: "avc", audioCodec: "aac", mime: "video/mp4" },
  "360p": { id: "360p", label: "360p", tag: "balanced · 350k h264", height: 360, bitrate: 350000, audioBitrate: AUDIO_BITRATE, codec: "avc", audioCodec: "aac", mime: "video/mp4" },
  "480p": { id: "480p", label: "480p", tag: "standard · 600k h264", height: 480, bitrate: 600000, audioBitrate: AUDIO_BITRATE, codec: "avc", audioCodec: "aac", mime: "video/mp4" },
};

const hasUtilizedAudio = (conversion) =>
  (conversion.utilizedTracks || []).some((track) => track.isAudioTrack());

// Feature-detected low-bitrate WebM presets, ordered by compression efficiency.
export const ULTRA_CANDIDATES = [
  {
    id: "ultra",
    label: "ultra",
    tag: "av1 + opus · 120k",
    codec: "av1",
    codecString: "av01.0.01M.08",
    audioCodec: "opus",
    height: 360,
    bitrate: 120000,
    audioBitrate: ULTRA_AUDIO_BITRATE,
    mime: "video/webm",
    compatNote: "ultra uses av1 + opus (webm). plays on chrome, firefox, edge, and modern safari (macOS 14+ / iOS 17.4+); older safari/iOS may not play it.",
  },
  {
    id: "ultra",
    label: "ultra",
    tag: "vp9 + opus · 140k",
    codec: "vp9",
    codecString: "vp09.00.21.08",
    audioCodec: "opus",
    height: 360,
    bitrate: 140000,
    audioBitrate: ULTRA_AUDIO_BITRATE,
    mime: "video/webm",
    compatNote: "ultra uses vp9 + opus (webm). plays on chrome, firefox, edge, and safari 17.4+; older iOS safari may not play it.",
  },
];

const MP4_START_BOXES = new Set(["ftyp", "moov", "mdat", "free", "wide", "skip", "meta", "styp", "pdin"]);

function parseBoxHeader(head, pos, total) {
  if (head.length < 8) return null;
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const size32 = view.getUint32(0, false);
  const type = String.fromCharCode(head[4], head[5], head[6], head[7]);
  let size;
  if (size32 === 0) {
    size = total - pos;
  } else if (size32 === 1) {
    if (head.length < 16) return null;
    const hi = view.getUint32(8, false);
    const lo = view.getUint32(12, false);
    size = hi * 4294967296 + lo;
    if (size < 16) return null;
  } else if (size32 < 8) {
    return null;
  } else {
    size = size32;
  }
  return { type, size };
}

// Walk top-level ISOBMFF boxes in a byte array to check if moov precedes mdat.
export function inspectMp4FastStartBytes(bytes) {
  const total = bytes.length;
  let pos = 0, hasFtyp = false, moovOffset = -1, mdatOffset = -1, steps = 0;
  while (pos + 8 <= total && steps++ < 4096) {
    const header = parseBoxHeader(bytes.subarray(pos, Math.min(total, pos + 16)), pos, total);
    if (!header) break;
    if (pos === 0 && !MP4_START_BOXES.has(header.type)) break;
    if (header.type === "ftyp") hasFtyp = true;
    else if (header.type === "moov" && moovOffset === -1) moovOffset = pos;
    else if (header.type === "mdat" && mdatOffset === -1) mdatOffset = pos;
    if (moovOffset !== -1 && mdatOffset !== -1) break;
    if (header.size <= 0 || pos + header.size > total) break;
    pos += header.size;
  }
  const isMp4 = hasFtyp || moovOffset !== -1;
  const fastStart = moovOffset !== -1 && (mdatOffset === -1 || moovOffset < mdatOffset);
  const needsRemux = moovOffset !== -1 && mdatOffset !== -1 && moovOffset > mdatOffset;
  return { isMp4, hasFtyp, moovOffset, mdatOffset, fastStart, needsRemux };
}

// Inspect a Blob, File, Uint8Array, or ArrayBuffer for MP4 faststart layout.
// For Blobs/Files, reads only 16-byte headers while seeking across top-level boxes.
export async function inspectMp4FastStart(input) {
  if (input instanceof Uint8Array) return inspectMp4FastStartBytes(input);
  if (ArrayBuffer.isView(input)) return inspectMp4FastStartBytes(new Uint8Array(input.buffer, input.byteOffset, input.byteLength));
  if (input instanceof ArrayBuffer) return inspectMp4FastStartBytes(new Uint8Array(input));
  const total = Number(input && input.size) || 0;
  let pos = 0, hasFtyp = false, moovOffset = -1, mdatOffset = -1, steps = 0;
  while (pos + 8 <= total && steps++ < 4096) {
    const head = new Uint8Array(await input.slice(pos, Math.min(total, pos + 16)).arrayBuffer());
    const header = parseBoxHeader(head, pos, total);
    if (!header) break;
    if (pos === 0 && !MP4_START_BOXES.has(header.type)) break;
    if (header.type === "ftyp") hasFtyp = true;
    else if (header.type === "moov" && moovOffset === -1) moovOffset = pos;
    else if (header.type === "mdat" && mdatOffset === -1) mdatOffset = pos;
    if (moovOffset !== -1 && mdatOffset !== -1) break;
    if (header.size <= 0 || pos + header.size > total) break;
    pos += header.size;
  }
  const isMp4 = hasFtyp || moovOffset !== -1;
  const fastStart = moovOffset !== -1 && (mdatOffset === -1 || moovOffset < mdatOffset);
  const needsRemux = moovOffset !== -1 && mdatOffset !== -1 && moovOffset > mdatOffset;
  return { isMp4, hasFtyp, moovOffset, mdatOffset, fastStart, needsRemux };
}

// Detect whether a file is a gateway-supported container ("video/mp4" or "video/webm").
export async function detectVideoMime(file) {
  const rawType = String((file && file.type) || "").toLowerCase().split(";")[0].trim();
  const name = String((file && file.name) || "").toLowerCase();
  let head = null;
  if (file instanceof Uint8Array) {
    head = file.subarray(0, Math.min(file.length, 64));
  } else if (file && typeof file.slice === "function" && file.size >= 8) {
    head = new Uint8Array(await file.slice(0, Math.min(file.size, 64)).arrayBuffer());
  }
  if (head && head.length >= 8) {
    // EBML header (1A 45 DF A3): accept only WebM DocType (reject Matroska .mkv).
    if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) {
      const ascii = String.fromCharCode(...head);
      if (ascii.includes("webm") || rawType === "video/webm" || name.endsWith(".webm")) return "video/webm";
      return null;
    }
    // ISOBMFF ftyp box: accept MP4, reject QuickTime-only .mov.
    if (head[4] === 0x66 && head[5] === 0x74 && head[6] === 0x79 && head[7] === 0x70) {
      const major = head.length >= 12 ? String.fromCharCode(head[8], head[9], head[10], head[11]) : "";
      if (major === "qt  " && rawType !== "video/mp4" && !name.endsWith(".mp4")) return null;
      return "video/mp4";
    }
  }
  if (rawType === "video/mp4" || rawType === "video/webm") return rawType;
  if (name.endsWith(".mp4")) return "video/mp4";
  if (name.endsWith(".webm")) return "video/webm";
  return null;
}

// Feature-detect WebCodecs AV1+Opus or VP9+Opus encode support.
export async function detectUltraPreset(env = globalThis) {
  const VideoEnc = env && env.VideoEncoder;
  const AudioEnc = env && env.AudioEncoder;
  if (!VideoEnc || typeof VideoEnc.isConfigSupported !== "function") return null;
  if (!AudioEnc || typeof AudioEnc.isConfigSupported !== "function") return null;

  const audioOk = await AudioEnc.isConfigSupported({
    codec: "opus",
    sampleRate: 48000,
    numberOfChannels: 1,
    bitrate: ULTRA_AUDIO_BITRATE,
  }).then((res) => Boolean(res && res.supported)).catch(() => false);
  if (!audioOk) return null;

  for (const candidate of ULTRA_CANDIDATES) {
    const videoOk = await VideoEnc.isConfigSupported({
      codec: candidate.codecString,
      width: 640,
      height: candidate.height,
      bitrate: candidate.bitrate,
      framerate: 24,
    }).then((res) => Boolean(res && res.supported)).catch(() => false);
    if (videoOk) return { ...candidate };
  }
  return null;
}

// Estimated raw byte size for a preset before encoding.
export function estimatePresetBytes(preset, durationSeconds, fileSize = 0) {
  if (!preset) return 0;
  if (preset.id === "original") return Math.max(0, Number(fileSize) || 0);
  const seconds = Math.max(0, Number(durationSeconds) || 0);
  const audioBps = preset.audioBitrate || AUDIO_BITRATE;
  return Math.ceil((preset.bitrate + audioBps) * seconds / 8);
}

// Exact character/byte length of a base64 data URL for `rawBytes` of `mime`.
export function dataUrlByteLength(rawBytes, mime = "video/mp4") {
  const prefix = ("data:" + mime + ";base64,").length;
  return prefix + Math.ceil(Math.max(0, rawBytes) / 3) * 4;
}

// Auto-select ORIGINAL when the file is eligible and already smaller than the
// default 480p estimate; otherwise pick 480p (or the largest preset <= 100 MiB).
export function chooseDefaultPreset({ fileSize, durationSeconds, originalEligible, presets = VIDEO_PRESETS }) {
  const est480 = estimatePresetBytes(presets["480p"], durationSeconds, fileSize);
  if (originalEligible && fileSize > 0 && fileSize <= MAX_MEDIA_BYTES && fileSize < est480) {
    return "original";
  }
  for (const key of ["480p", "360p", "240p"]) {
    if (presets[key] && estimatePresetBytes(presets[key], durationSeconds, fileSize) <= MAX_MEDIA_BYTES) {
      return key;
    }
  }
  return "240p";
}

// Lossless MP4 faststart remux via mediabunny packet copy (zero re-encoding).
// Returns { bytes, mime } on success, or null if any track cannot be copied losslessly.
export async function remuxMp4FastStart(file, onProgress) {
  const { Input, Output, Conversion, BlobSource, BufferTarget, Mp4OutputFormat, ALL_FORMATS } = await import("mediabunny");
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: "in-memory" }), target: new BufferTarget() });
  const conversion = await Conversion.init({
    input,
    output,
    copy: { mode: "forced" },
    showWarnings: false,
  });
  if (!conversion.isValid || conversion.discardedTracks.length > 0) return null;
  if (onProgress) conversion.onProgress = onProgress;
  await conversion.execute();
  return { bytes: new Uint8Array(output.target.buffer), mime: "video/mp4" };
}

export async function compressVideo(file, preset, onProgress) {
  const { height, bitrate, codec = "avc", audioCodec = "aac", audioBitrate = AUDIO_BITRATE, mime = "video/mp4" } = preset;
  const { Input, Output, Conversion, BlobSource, BufferTarget, Mp4OutputFormat, WebMOutputFormat, ALL_FORMATS } = await import("mediabunny");
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  const hasAudio = (await input.getAudioTracks()).length > 0;
  // Never upscale: a source already below the preset keeps its own height.
  const video = (track) => ({ height: Math.min(height, track.displayHeight), fit: "contain", codec, bitrate });
  const audioCodecs = mime === "video/mp4" && audioCodec === "aac" ? AUDIO_CODECS : [audioCodec];

  let output = null;
  let conversion = null;
  for (const targetAudioCodec of audioCodecs) {
    const format = mime === "video/webm" ? new WebMOutputFormat() : new Mp4OutputFormat({ fastStart: "in-memory" });
    output = new Output({ format, target: new BufferTarget() });
    const audio = { codec: targetAudioCodec, numberOfChannels: 1, bitrate: audioBitrate };
    if (targetAudioCodec === "opus") audio.sampleRate = 48000;
    conversion = await Conversion.init({ input, output, video, audio });
    if (!hasAudio || (conversion.isValid && hasUtilizedAudio(conversion))) break;
  }

  if (!conversion.isValid) {
    throw new Error("this video cannot be converted in this browser: " + conversion.discardedTracks.map((d) => d.reason).join(", "));
  }
  if (hasAudio && !hasUtilizedAudio(conversion)) {
    const reasons = conversion.discardedTracks
      .filter((d) => d.track.isAudioTrack())
      .map((d) => d.reason)
      .join(", ");
    throw new Error(
      "Could not preserve audio in this browser (" +
      (reasons || "audio track discarded") +
      "). Convert to H.264 + AAC/Opus or try another browser before uploading."
    );
  }
  if (onProgress) conversion.onProgress = onProgress;
  await conversion.execute();
  const bytes = new Uint8Array(output.target.buffer);
  if (bytes.length > MAX_MEDIA_BYTES) {
    throw new Error("video exceeds the 100 MiB gateway limit. pick a smaller preset (240p or ultra).");
  }
  return { bytes, mime };
}

// Prepare a video for upload according to `preset`:
// - "original": exact pass-through for WebM or faststart MP4; lossless faststart remux for non-faststart MP4.
// - "240p" / "360p" / "480p" / "ultra": WebCodecs transcode via compressVideo.
export async function prepareVideo(file, preset, onProgress) {
  if (!file || !file.size) throw new Error("no video file selected.");
  if (preset && preset.id === "original") {
    if (file.size > MAX_MEDIA_BYTES) {
      throw new Error("this file exceeds the 100 MiB gateway limit. pick a smaller preset (240p or ultra).");
    }
    const mime = await detectVideoMime(file);
    if (!mime) throw new Error("original pass-through only supports mp4 or webm files.");
    if (mime === "video/webm") {
      return { bytes: new Uint8Array(await file.arrayBuffer()), mime: "video/webm", mode: "passthrough", note: null };
    }
    const layout = await inspectMp4FastStart(file);
    if (layout.fastStart) {
      return { bytes: new Uint8Array(await file.arrayBuffer()), mime: "video/mp4", mode: "passthrough", note: null };
    }
    if (layout.needsRemux) {
      try {
        const remuxed = await remuxMp4FastStart(file, onProgress);
        if (remuxed) {
          if (remuxed.bytes.length > MAX_MEDIA_BYTES) {
            throw new Error("video exceeds the 100 MiB gateway limit. pick a smaller preset (240p or ultra).");
          }
          return { bytes: remuxed.bytes, mime: "video/mp4", mode: "remux", note: "moved moov header to the start without re-encoding." };
        }
      } catch (e) {
        if (/100 MiB/.test(String(e && e.message))) throw e;
      }
      return {
        bytes: new Uint8Array(await file.arrayBuffer()),
        mime: "video/mp4",
        mode: "passthrough-fallback",
        note: "could not move moov header without re-encoding; keeping original file (may buffer before playing).",
      };
    }
    return {
      bytes: new Uint8Array(await file.arrayBuffer()),
      mime: "video/mp4",
      mode: "passthrough-fallback",
      note: "could not verify faststart layout; keeping original file as-is.",
    };
  }
  const out = await compressVideo(file, preset, onProgress);
  return { bytes: out.bytes, mime: out.mime, mode: "transcode", note: preset && preset.compatNote ? preset.compatNote : null };
}
