// video_compress.js - the single video-compression step for SolTube uploads.
// Re-encodes in the browser with WebCodecs (through mediabunny) to H.264 + AAC
// (falling back to Opus if the browser cannot encode AAC) mp4 at a target
// height and bitrate. Bitrate is what decides the size, so a preset's output
// is known before encoding: (video + audio bitrate) * seconds / 8.
// The moov atom is written first so the gateway can stream it by byte range.
import { Input, Output, Conversion, BlobSource, BufferTarget, Mp4OutputFormat, ALL_FORMATS } from "mediabunny";

// Mono: Chrome's AAC encoder intermittently fails ("Encoding error") on stereo
// at this bitrate (5 of 6 runs in testing); mono at 48 kbps, or stereo at
// 96 kbps and up, never did.
export const AUDIO_BITRATE = 48000;
// Prefer AAC for widest playback compatibility; fall back to Opus in MP4 on
// browsers without a WebCodecs AAC encoder (e.g. Firefox, Linux Chromium/Brave).
export const AUDIO_CODECS = ["aac", "opus"];
export const VIDEO_PRESETS = {
  "240p": { height: 240, bitrate: 200000 },
  "360p": { height: 360, bitrate: 350000 },
  "480p": { height: 480, bitrate: 600000 },
};

const hasUtilizedAudio = (conversion) =>
  (conversion.utilizedTracks || []).some((track) => track.isAudioTrack());

export async function compressVideo(file, { height, bitrate }, onProgress) {
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  const hasAudio = (await input.getAudioTracks()).length > 0;
  const video = (track) => ({ height: Math.min(height, track.displayHeight), fit: "contain", codec: "avc", bitrate });

  let output = null;
  let conversion = null;
  for (const codec of AUDIO_CODECS) {
    output = new Output({ format: new Mp4OutputFormat({ fastStart: "in-memory" }), target: new BufferTarget() });
    conversion = await Conversion.init({
      input, output,
      // Never upscale: a source already below the preset keeps its own height.
      video,
      audio: { codec, numberOfChannels: 1, bitrate: AUDIO_BITRATE },
    });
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
  conversion.onProgress = onProgress;
  await conversion.execute();
  return { bytes: new Uint8Array(output.target.buffer), mime: "video/mp4" };
}
