// browser.js - the bridge between the ESM core (SDK-backed) and the site's
// classic jQuery page module. It exposes a small window.iqCodein surface and
// fires "iqcodein:ready". The process shim is set by a classic <script> in
// index.html before this module evaluates, because the SDK reads process.env
// at load. The SDK and web3.js resolve through the page's <script type=importmap>.
import { Connection, PublicKey } from "@solana/web3.js";
import { setRpcUrl, setSenderUrl, getSenderUrl, reader, contract } from "@iqlabs-official/solana-sdk";
import { deriveBurner } from "./burner.js";
import { listWallets, connectWallet, getWalletProvider, disconnectWallet } from "./wallets.js?v=2";
import { estimateCost, estimateSeconds, syncRent } from "./cost.js?v=10";
import { inscribe, inscribeMeta, sweep } from "./inscribe.js?v=15";
import { uploadVideo, quoteVideo, videoBudget, postComment } from "./soltube.js?v=7";
import { readLikes, setLike } from "./likes.js?v=1";
import { feedTablePda, soltubeTablePda, commentsTablePda, commentAnchor, programId } from "./feed.js?v=2";
import { toAscii } from "./ascii.js?v=1";
import { notifyGateways } from "./gateway_notify.js?v=1";
import { steadyTimers } from "./steady_timers.js?v=1";

// Live default write RPC. NOTE: api.mainnet-beta.solana.com 403s every browser
// request (it blocks any call carrying an Origin header), so it cannot be the
// default for a client that writes. publicnode is a free, keyless, CORS-open
// mainnet endpoint (ACAO:*) that serves the write-path methods, so writes work
// out of the box; heavy/large uploads can still set their own RPC (over-cap flow).
const DEFAULT_RPC = "https://solana-rpc.publicnode.com";
// The feed's cluster (from DEFAULT_RPC), used for the Solscan link. It also
// namespaces the saved-RPC key, so a devnet-era override never carries over to
// mainnet writes (a stale devnet endpoint returned 403 after the mainnet flip).
const CLUSTER = DEFAULT_RPC.indexOf("devnet") >= 0 ? "devnet" : "mainnet-beta";
const RPC_KEY = "iq6900_rpc_" + CLUSTER;
let activeRpc = DEFAULT_RPC;
// Restore the user's own RPC across reloads (localStorage stays client-side,
// never sent to a server). First drop the legacy, non-cluster-namespaced key,
// which could hold a devnet endpoint that 403s on mainnet, so old testers reset
// to the working default on the next load.
try {
  localStorage.removeItem("iq6900_rpc");
  const saved = localStorage.getItem(RPC_KEY); if (saved) activeRpc = saved;
} catch (e) {}
setRpcUrl(activeRpc);
// Inscription transactions go straight to the slot leaders through the IQ
// sender instead of the RPC's send queue. It takes IQ program transactions
// only, and a send it refuses or cannot take falls back to the RPC inside the
// SDK. Mainnet only: the sender has no devnet leaders.
if (CLUSTER === "mainnet-beta") setSenderUrl("https://gateway.iqlabs.dev/sender/tpu/rpc");

// Reads go through the gateway (a hosted cache that assembles rows from chain),
// not per-tx RPC, so opening the board is one HTTP call instead of a 429 storm.
// Same pattern as iq-chan / iq-wide-web: fallback list + a localStorage override.
// 404 is a real answer (empty table), so it ends the fallback chain like 2xx.
// The gateway must match DEFAULT_RPC's cluster: the mainnet feed reads from the
// mainnet gateway (it indexes any mainnet table by PDA, including our db_root).
const GATEWAYS = ["https://gateway.iqlabs.dev"];
const GATEWAY_KEY = "iq6900_gateway";
function gateways() {
  try { const c = localStorage.getItem(GATEWAY_KEY); if (c) return [c, ...GATEWAYS]; } catch (e) {}
  return GATEWAYS;
}
async function gwFetch(path, init) {
  for (const gw of gateways()) {
    try { const res = await fetch(gw + path, init); if (res.ok || res.status === 404) return res; } catch (e) {}
  }
  throw new Error("all gateways unreachable");
}

const feedTable = feedTablePda.toBase58();
const soltubeTable = soltubeTablePda.toBase58();

// One page of a table's rows, newest first: { rows, nextCursor }. Pass the
// previous nextCursor as `before` to page older rows (the gateway derives the
// cursor from its signature scan). The SDK reader returns the same row shape
// ({...cols, __txSignature}); it is the fallback for when no gateway can read
// the chain, taken only on the user's own RPC, since running it on the shared
// public RPC is exactly the 429 storm the gateway avoids.
async function readRows(tablePda, limit, before) {
  try {
    let path = `/table/${tablePda.toBase58()}/rows?limit=${limit}`;
    if (before) path += `&before=${before}`;
    const res = await gwFetch(path);
    if (res.status === 404) return { rows: [], nextCursor: null };
    const data = await res.json();
    return { rows: Array.isArray(data?.rows) ? data.rows : [], nextCursor: data?.nextCursor ?? null };
  } catch (e) {
    if (activeRpc === DEFAULT_RPC) return { rows: [], nextCursor: null };
    return { rows: await reader.readTableRows(tablePda, { limit }), nextCursor: null };
  }
}

// One wallet's rows of a table, newest first. /user/{pubkey}/assets returns
// tx-index entries (signature, metadata, ...), NOT decoded rows, and lists
// every write that touched the wallet's inventory PDA whatever its table. So
// decode them through /slice and keep the rows that carry `column`, which
// only this table's rows have (user_init and chunk txs decode to an empty row).
async function readOwned(table, pubkey, limit, column) {
  try {
    const res = await gwFetch(`/user/${pubkey}/assets?limit=${limit}`);
    if (res.status === 404) return { rows: [], nextCursor: null };
    const data = await res.json();
    const assets = Array.isArray(data) ? data : (data.assets ?? []);
    const sigs = assets.map((a) => a.signature).filter(Boolean).slice(0, 50);
    if (!sigs.length) return { rows: [], nextCursor: null };
    const sres = await gwFetch(`/table/${table}/slice?sigs=${sigs.join(",")}`);
    const sdata = sres.ok ? await sres.json() : {};
    const bySig = {};
    (Array.isArray(sdata.rows) ? sdata.rows : []).forEach((r) => { if (r.__txSignature) bySig[r.__txSignature] = r; });
    return { rows: sigs.map((s) => bySig[s]).filter((r) => r && r[column]), nextCursor: null };
  } catch (e) {
    if (activeRpc === DEFAULT_RPC) return { rows: [], nextCursor: null };
    const rows = await reader.readTableRows(contract.getUserInventoryPda(new PublicKey(pubkey), programId), { limit });
    return { rows: rows.filter((r) => r && r[column]), nextCursor: null };
  }
}

// One decoded row of a table by its tx signature, or null.
async function sliceRow(table, sig) {
  const res = await gwFetch(`/table/${table}/slice?sigs=${sig}`);
  return res.ok ? ((await res.json()).rows || [])[0] || null : null;
}

// light (2 sends a second) whatever the RPC. It is mainnet-verified to 512KB on
// the public RPC with 0 errors, and a user's own key is not assumed to allow
// more: a free Helius key sits far below "medium" (50 a second) and answered
// an upload with hundreds of 429s. Faster profiles are a manual pick.
// With the sender, sends do not count against the RPC's limit, so they go 30
// at a time, up to 50 a second (the sender takes 64 open requests across
// everyone; past that a send falls back to the RPC). Reads keep the light pace.
export const recommendSpeed = () => (getSenderUrl() ? { maxRps: 50, maxConcurrencyUpload: 30 } : "light");

// Manual speed override from the big-file popup; "auto" defers to recommendSpeed.
const SPEED_KEY = "iq6900_speed";
const getSpeed = () => { try { return localStorage.getItem(SPEED_KEY) || "auto"; } catch (e) { return "auto"; } };
// The speed a write should use: the user's manual pick, else the RPC's default.
const uploadSpeed = () => (getSpeed() !== "auto" ? getSpeed() : recommendSpeed());
const setSpeed = (s) => { try { s === "auto" ? localStorage.removeItem(SPEED_KEY) : localStorage.setItem(SPEED_KEY, s); } catch (e) {} };

// An upload keeps its pace when the tab goes to the background.
const steady = (write) => async (args) => {
  const undo = steadyTimers();
  try { return await write(args); } finally { undo(); }
};

window.iqCodein = {
  connect: (rpc) => new Connection(rpc || activeRpc, "confirmed"),
  setRpc: (rpc) => { activeRpc = rpc || DEFAULT_RPC; try { rpc ? localStorage.setItem(RPC_KEY, rpc) : localStorage.removeItem(RPC_KEY); } catch (e) {} setRpcUrl(activeRpc); },
  hasOwnRpc: () => activeRpc !== DEFAULT_RPC,
  setGateway: (url) => { try { url ? localStorage.setItem(GATEWAY_KEY, url) : localStorage.removeItem(GATEWAY_KEY); } catch (e) {} },
  deriveBurner,
  // Solana wallets: every Wallet Standard wallet (Jupiter, MetaMask, Solflare,
  // ...) plus Phantom/Backpack, behind the same contract as evm.js so the page
  // runs one connect flow for both chains.
  getWallets: () => listWallets().map(({ id, name, icon, provider }) => ({ id, name, icon, selected: provider === getWalletProvider() })),
  getWalletProvider,
  disconnectWallet,
  connectWallet: (opts) => connectWallet(opts),
  estimateCost,
  estimateSeconds,
  inscribe: steady(inscribe),
  sweep,
  recommendSpeed,
  getSpeed,
  setSpeed,
  uploadSpeed,
  feedTable,
  inscribeMeta,
  // SolTube: one funded upload = the video inscription + its list row (soltube.js).
  uploadVideo: steady(uploadVideo),
  quoteVideo,
  videoBudget,
  // Preset estimation, faststart inspection, lossless pass-through/remux, and
  // WebCodecs transcode (video_compress.js). mediabunny itself loads lazily inside.
  videoTool: async () => import("./video_compress.js?v=2"),
  videoPresets: async () => (await import("./video_compress.js?v=2")).VIDEO_PRESETS,
  compressVideo: async (file, preset, onProgress) => (await import("./video_compress.js?v=2")).compressVideo(file, preset, onProgress),
  prepareVideo: async (file, preset, onProgress) => (await import("./video_compress.js?v=2")).prepareVideo(file, preset, onProgress),
  // The coin's ON-CHAIN uri. Always the canonical gateway (never a custom
  // localStorage override): the path segment IS the metadata inscription's tx
  // signature, so the link stays chain-recoverable even if this host dies.
  // /token-meta serves the inscribed JSON verbatim (/meta is taken by the
  // asset-synthesis route and must not change - it is a public contract).
  metaUrl: (sig) => GATEWAYS[0] + "/token-meta/" + sig,
  // Same canonical-gateway rule for the coin image: /img reconstructs an image
  // inscription's raw bytes, /render draws text and ascii as a terminal card.
  imgUrl: (sig) => GATEWAYS[0] + "/img/" + sig + ".png",
  // A video inscription streamed by byte range, for <video src>.
  mediaUrl: (sig) => GATEWAYS[0] + "/media/" + sig,
  renderUrl: (sig) => GATEWAYS[0] + "/render/" + sig,

  // Trade link for a launch registry row shown on the board (markets and
  // launching themselves live on inscribe.codes).
  market: {
    tradeLabel: "VIEW ON PUMP.FUN",
    tradeShort: "Pump",
    tradeName: "pump.fun",
    tradeUrl: (mint) => "https://pump.fun/coin/" + mint,
  },
  // board = the global feed table rows; videos = the soltube table rows
  // ({src, title, poster, who}); mine = the user's assets (the gateway resolves
  // the inventory PDA our writes reference).
  readBoard: (limit = 24, before) => readRows(feedTablePda, limit, before),
  readVideos: (limit = 24, before) => readRows(soltubeTablePda, limit, before),
  readMine: (pubkey, limit = 24) => readOwned(feedTable, pubkey, limit, "kind"),
  readMyVideos: (pubkey, limit = 24) => readOwned(soltubeTable, pubkey, limit, "src"),
  // One decoded row by tx signature, for share links. `/slice` returns the same
  // {kind,body,who,...} row shape as `/rows` (unlike `/data`, which is null for
  // multi-chunk writes). Falls back to the SDK reader on the user's own RPC.
  readOne: async (sig) => {
    try { const row = await sliceRow(feedTable, sig); if (row) return row; } catch (e) {}
    // Not in the index (e.g. a launch's album-art inscription, written but
    // never notified): reassemble per-tx so it loads instead of failing. Works
    // even on the default RPC, which blocks the browser reader below.
    try {
      const dr = await gwFetch(`/data/${sig}`);
      if (dr.ok) { const j = await dr.json(); return Object.assign(JSON.parse(j.data), { __txSignature: j.signature || sig, __signer: j.signer, __blockTime: j.blockTime }); }
    } catch (e) {}
    if (activeRpc === DEFAULT_RPC) return null;
    const out = await reader.readCodeIn(sig);
    try { return JSON.parse(out.data); } catch (e) { return { kind: "text", body: out.data || "" }; }
  },
  // One video's list row by its tx signature, for a watch link.
  readVideo: (sig) => sliceRow(soltubeTable, sig).catch(() => null),
  // One page of a video's comments, newest first, read by the video's anchor.
  // Anyone can put that address in any tx, so only comment rows naming this
  // video are kept.
  readComments: async (src, limit = 50, before) => {
    const page = await readRows(commentAnchor(src), limit, before);
    return { rows: page.rows.filter((row) => row && row.video === src && typeof row.body === "string"), nextCursor: page.nextCursor };
  },
  // Writes a comment and tells the gateway about it under both addresses it
  // lists by (the table and the video's anchor).
  postComment: async (args) => {
    const out = await postComment(args);
    for (const address of [commentsTablePda, commentAnchor(args.src)]) window.iqCodein.notify(out.sig, out.row, address.toBase58());
    return out;
  },
  readLikes, setLike,
  watchUrl: (sig) => {
    const url = new URL(window.location.pathname, window.location.origin);
    url.searchParams.set("menu", "soltube");
    url.searchParams.set("v", sig);
    return url.href;
  },
  // Open the site's board and record viewer directly, without wallet connection.
  // Keep legacy ?txid= links on their original reader.
  viewUrl: (sig) => {
    const url = new URL(window.location.pathname, window.location.origin);
    url.searchParams.set("menu", "codein");
    url.searchParams.set("post", sig);
    return url.href;
  },
  solscanUrl: (sig) => `https://solscan.io/tx/${sig}${CLUSTER === "devnet" ? "?cluster=devnet" : ""}`,
  // The IQ browser page for a wallet: every inscription that wallet owns. The
  // row's `who` is the user's main wallet (the burner only signs), so this is
  // the real profile, not the throwaway signer.
  profileUrl: (wallet) => `https://browser.iqlabs.dev/${wallet}`,
  // A wallet's IQ profile (the one edited on browser.iqlabs.dev): its name and
  // an <img src> for its picture, each null when unset. The picture is either
  // an inscription's tx signature, served by /img, or a plain https URL.
  readProfile: async (wallet) => {
    try {
      const res = await gwFetch(`/user/${wallet}/profile`);
      const profile = res.ok ? await res.json() : {};
      const picture = String(profile.profilePicture || "").trim();
      return {
        name: profile.name ? String(profile.name) : null,
        picture: /^[1-9A-HJ-NP-Za-km-z]{80,100}$/.test(picture) ? GATEWAYS[0] + "/img/" + picture
          : /^https:\/\//.test(picture) ? picture : null,
      };
    } catch (e) { return { name: null, picture: null }; }
  },
  cluster: CLUSTER,
  toAscii, // shared image -> ASCII port of the art generator (ascii.js)
  // Shrink a decoded image (canvas ImageData) to WebP via the SAME compressor the
  // NFT creator uses (image_compress.js: @jsquash resize + webp). Lazy-imported so
  // the wasm only loads when a user actually compresses. Returns {bytes, mime}.
  compressImage: async (imageData, opts) => (await import("./image_compress.js?v=1")).compressImage(imageData, opts),
  // Best-effort after a confirmed write: tells the gateway to cache the new tx
  // and inject the row, so the board shows it before the next re-index. Never
  // block or fail the inscription on this (the write is already on chain).
  // `table` is the row's table: the feed by default, soltubeTable for a video.
  soltubeTable,
  notify: (sig, row, table = feedTable) => notifyGateways(
    gateways().map(gw => `${gw}/table/${table}/notify`),
    { txSignature: sig, row },
  ),
};
// Chain registry: the page module swaps window.iqCodein between adapters when
// the route moves between ?menu=codein (this file) and ?menu=hoodin (evm.js).
// Budgets use the chain's own rent rate once it is known; a failed read leaves
// the older, higher rate in place, which only over-funds (and is swept back).
syncRent(window.iqCodein.connect()).catch(() => {});
window.iqCodeinChains = Object.assign(window.iqCodeinChains || {}, { solana: window.iqCodein });
window.dispatchEvent(new Event("iqcodein:ready"));
