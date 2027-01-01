// soltube.js - the write flow for one SolTube video.
// Two inscriptions, one wallet signature: the mp4 goes on chain as a plain
// code-in (its tx signature is the video's id, and the gateway streams it from
// /media/{sig}), then a small row in the soltube table lists it. The bytes stay
// out of the table so listing videos never downloads them.
import { writer } from "@iqlabs-official/solana-sdk";
import { soltubeSeed, commentsSeed, commentAnchor } from "./feed.js?v=2";
import { estimateCost, estimateSeconds, getAccountRent } from "./cost.js?v=10";
import { topUp, sweep, writeFeedRow } from "./inscribe.js?v=15";

// The landed video of an unfinished upload. A retry of the same file skips
// straight to the row instead of paying for the bytes twice.
const PENDING_KEY = "iq6900_soltube_pending";
// Gateway /media/:id raw byte cap (100 MiB).
export const MAX_MEDIA_BYTES = 100 * 1024 * 1024;

export function videoMime(video) {
  const match = /^data:(video\/(?:mp4|webm))(?:;[^,]*)?;base64,/i.exec(String(video || ""));
  return match ? match[1].toLowerCase() : "video/mp4";
}

export function videoFilename(mime) {
  return mime === "video/webm" ? "video.webm" : "video.mp4";
}

function rawDataUrlBytes(video) {
  const text = String(video || "");
  const comma = text.indexOf(",");
  if (comma < 0) return size(text);
  const b64 = text.slice(comma + 1);
  const pad = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.floor(b64.length * 3 / 4) - pad;
}

function assertUnderMediaCap(video) {
  if (rawDataUrlBytes(video) > MAX_MEDIA_BYTES) {
    throw new Error("video exceeds the 100 MiB gateway limit. pick a smaller preset (240p or ultra).");
  }
}

// What an upload of `videoBytes` plus its `rowBytes` list row costs, in
// lamports. `network` is every tx fee plus the session account the chunks pass
// through, `fee` the program's write fees, `accountRent` the one-time
// inscription accounts (0 after a wallet's first upload). The wallet signs for
// `total`; `buffer` is the part of it that sweeps back.
export function videoBudget(videoBytes, rowBytes, accountRent) {
  const video = estimateCost(videoBytes, { accountRent });
  const row = estimateCost(rowBytes, { accountRent: 0 });
  const network = video.network + video.rent - accountRent + row.network;
  const fee = video.codeInFee + row.codeInFee;
  const total = video.total + row.total;
  return {
    chunks: video.chunks, network, fee, accountRent, total,
    buffer: total - network - fee - accountRent,
    seconds: estimateSeconds(videoBytes + rowBytes),
  };
}

const size = (text) => new TextEncoder().encode(text).length;
const rowOf = (src, card, wallet) => JSON.stringify({ src, ...card, who: wallet.publicKey.toBase58() });
// A signature is 87-88 base58 chars, so the row is sized before it exists.
const rowSize = (card, wallet) => size(rowOf("1".repeat(88), card, wallet));

// The budget for this exact upload, quoting only the inscription accounts the
// burner still lacks. Reads the chain, spends nothing.
export async function quoteVideo({ connection, wallet, burner, video, card }) {
  assertUnderMediaCap(video);
  return videoBudget(size(video), rowSize(card, wallet), await getAccountRent(connection, burner.publicKey));
}

// `video` and `card.poster` are base64 data URLs (video/mp4 or video/webm and a small image);
// `card` is the row's other columns: { title, poster, dur, res, size }.
// `resume` is the SDK's { known, onLanded }: the landed chunk signatures of an
// unfinished upload, so continuing it does not read them back.
// onStage reports "funded", "listing" and "refund" as each step begins.
export async function uploadVideo({ connection, wallet, burner, video, card, speed, resume, onProgress, onStage }) {
  assertUnderMediaCap(video);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(video));
  const id = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  let pending = null;
  try { pending = JSON.parse(localStorage.getItem(PENDING_KEY)); } catch (e) {}
  let src = pending && pending.id === id ? pending.src : null;

  await topUp(connection, wallet, burner.publicKey, src
    ? estimateCost(rowSize(card, wallet), { accountRent: await getAccountRent(connection, burner.publicKey) }).total
    : (await quoteVideo({ connection, wallet, burner, video, card })).total);
  onStage("funded");

  if (!src) {
    const mime = videoMime(video);
    src = await writer.codeIn({ connection, signer: burner, resume }, video, videoFilename(mime), 0, mime, onProgress, speed);
    try { localStorage.setItem(PENDING_KEY, JSON.stringify({ id, src })); } catch (e) {}
  }
  onStage("listing");
  const sig = await writeFeedRow({ connection, burner, tableSeed: soltubeSeed, row: rowOf(src, card, wallet), owner: wallet.publicKey, speed });
  try { localStorage.removeItem(PENDING_KEY); } catch (e) {}

  // Both writes are on chain; a sweep hiccup must not surface as a failure.
  onStage("refund");
  const refunded = await sweep(connection, burner, wallet.publicKey).catch((e) => { console.warn("[soltube] sweep skipped:", e && e.message); return 0; });
  return { sig, src, refunded };
}

// What the burner is topped up to when it cannot pay for a comment, so the
// comments after it need no wallet popup. It stays the user's: any upload or
// inscription sweeps the burner back, and so does the withdraw link.
const COMMENT_FLOAT = 20_000_000;

// One comment on the video whose inscription is `src`; `parent` is the
// signature of the comment it answers, "" for a top-level one. Returns
// { sig, row } with the row as written.
export async function postComment({ connection, wallet, burner, src, body, parent }) {
  const row = { video: src, body, parent, who: wallet.publicKey.toBase58() };
  const text = JSON.stringify(row);
  const cost = estimateCost(size(text), { accountRent: await getAccountRent(connection, burner.publicKey) }).total;
  if (await connection.getBalance(burner.publicKey) < cost) await topUp(connection, wallet, burner.publicKey, Math.max(cost, COMMENT_FLOAT));
  const sig = await writeFeedRow({ connection, burner, tableSeed: commentsSeed, row: text, owner: wallet.publicKey, anchors: [commentAnchor(src)] });
  return { sig, row };
}
