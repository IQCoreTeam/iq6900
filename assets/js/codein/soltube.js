// soltube.js - the write flow for one SolTube video.
// Two inscriptions, one wallet signature: the mp4 goes on chain as a plain
// code-in (its tx signature is the video's id, and the gateway streams it from
// /media/{sig}), then a small row in the soltube table lists it. The bytes stay
// out of the table so listing videos never downloads them.
import { writer } from "@iqlabs-official/solana-sdk";
import { soltubeSeed } from "./feed.js";
import { estimateCost, estimateSeconds, getAccountRent } from "./cost.js?v=7";
import { topUp, sweep, writeFeedRow } from "./inscribe.js?v=10";

// The landed video of an unfinished upload. A retry of the same file skips
// straight to the row instead of paying for the bytes twice.
const PENDING_KEY = "iq6900_soltube_pending";

// Funding and expected spend for a video of `videoBytes` plus its `rowBytes`
// list row. `total` is what the burner is funded with; `spend` is the part
// that stays on chain (the rest sweeps back to the wallet).
export function videoBudget(videoBytes, rowBytes, accountRent) {
  const video = estimateCost(videoBytes, { accountRent });
  const row = estimateCost(rowBytes, { accountRent: 0 });
  return {
    total: video.total + row.total,
    spend: video.network + video.codeInFee + video.rent + row.network + row.codeInFee,
    seconds: estimateSeconds(videoBytes + rowBytes),
  };
}

// `video` and `poster` are base64 data URLs (video/mp4 and a small image).
export async function uploadVideo({ connection, wallet, burner, video, title, poster, speed, onProgress }) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(video));
  const id = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  let pending = null;
  try { pending = JSON.parse(localStorage.getItem(PENDING_KEY)); } catch (e) {}
  let src = pending && pending.id === id ? pending.src : null;

  const who = wallet.publicKey.toBase58();
  const rowOf = (s) => JSON.stringify({ src: s, title, poster, who });
  const size = (text) => new TextEncoder().encode(text).length;
  // A signature is 87-88 base58 chars, so the row is sized before it exists.
  const rowBytes = size(rowOf("1".repeat(88)));
  const accountRent = await getAccountRent(connection, burner.publicKey);
  await topUp(connection, wallet, burner.publicKey, src
    ? estimateCost(rowBytes, { accountRent }).total
    : videoBudget(size(video), rowBytes, accountRent).total);

  if (!src) {
    src = await writer.codeIn({ connection, signer: burner }, video, "video.mp4", 0, "video/mp4", onProgress, speed);
    try { localStorage.setItem(PENDING_KEY, JSON.stringify({ id, src })); } catch (e) {}
  }
  const sig = await writeFeedRow({ connection, burner, tableSeed: soltubeSeed, row: rowOf(src), owner: wallet.publicKey, speed });
  try { localStorage.removeItem(PENDING_KEY); } catch (e) {}

  // Both writes are on chain; a sweep hiccup must not surface as a failure.
  await sweep(connection, burner, wallet.publicKey).catch((e) => console.warn("[soltube] sweep skipped:", e && e.message));
  return { sig, src };
}
