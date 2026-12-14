// feed.js - the single source of truth for the on-chain identity of the site's
// tables. Every surface (board reads, inscribe writes, the one-time setup)
// derives its PDAs from here, so a table can never drift between callers.
import { contract, utils } from "@iqlabs-official/solana-sdk";
import { PublicKey } from "@solana/web3.js";

export const DB_ROOT_LABEL = "iq6900-codein-feed-v1";
export const FEED_LABEL = "global-feed";
export const FEED_COLUMNS = ["kind", "body", "who"];
// SolTube keeps video bytes out of its table: `src` is the tx signature of a
// separate code-in inscription holding the mp4, so listing videos stays small.
// `poster` is a small image data URL; `dur` is seconds, `res` the frame height
// and `size` the mp4's bytes, so a card renders without touching the video.
export const SOLTUBE_LABEL = "soltube";
export const SOLTUBE_COLUMNS = ["src", "title", "poster", "dur", "res", "size", "who"];
// inscribe.codes launch registry: one small row per launched coin, kept out of
// the feed so listing coins never carries the board's images. `src` is the
// inscription the coin was made from, `meta` its inscribed metadata JSON,
// `pair` the quote mint when it is not SOL, `at` the launch time in seconds.
export const TOKENS_LABEL = "tokens";
export const TOKENS_COLUMNS = ["mint", "name", "symbol", "src", "meta", "pair", "at", "who"];
export const ID_COL = "who"; // every table keys rows by the owner wallet

export const programId = contract.createInstructionBuilder().programId;
export const dbRootSeed = utils.toSeedBytes(DB_ROOT_LABEL);
export const feedSeed = utils.toSeedBytes(FEED_LABEL);
export const dbRootPda = contract.getDbRootPda(dbRootSeed, programId);
export const feedTablePda = contract.getTablePda(dbRootPda, feedSeed, programId);
export const soltubeSeed = utils.toSeedBytes(SOLTUBE_LABEL);
export const soltubeTablePda = contract.getTablePda(dbRootPda, soltubeSeed, programId);
export const tokensSeed = utils.toSeedBytes(TOKENS_LABEL);
export const tokensTablePda = contract.getTablePda(dbRootPda, tokensSeed, programId);

// SolTube comments: one table for every video. A comment's tx also carries the
// video's anchor, an address derived here and never created, so one video's
// comments list by that address (the way BlockChan lists a board's feed).
export const COMMENTS_LABEL = "soltube-comments";
export const COMMENTS_COLUMNS = ["video", "body", "parent", "who"];
export const commentsSeed = utils.toSeedBytes(COMMENTS_LABEL);
export const commentsTablePda = contract.getTablePda(dbRootPda, commentsSeed, programId);
export const commentAnchor = (src) => PublicKey.findProgramAddressSync(
  [new TextEncoder().encode(COMMENTS_LABEL), programId.toBytes(), dbRootPda.toBytes(), utils.toSeedBytes(src)], programId)[0];
