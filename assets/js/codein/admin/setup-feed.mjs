// One-time admin: create the db_root + its tables on the current cluster.
// Only the db_root creator can create a table; row writes stay open (no
// writers list) so any user's burner can post. Run once per cluster.
//   RPC=<url> node admin/setup-feed.mjs <owner-keypair.json>
import { readFileSync } from "node:fs";
import { Connection, Keypair, Transaction, sendAndConfirmTransaction, SystemProgram } from "@solana/web3.js";
import { contract, writer, setRpcUrl } from "@iqlabs-official/solana-sdk";
import { dbRootSeed, dbRootPda, ID_COL, feedSeed, feedTablePda, FEED_LABEL, FEED_COLUMNS, soltubeSeed, soltubeTablePda, SOLTUBE_LABEL, SOLTUBE_COLUMNS, commentsSeed, commentsTablePda, COMMENTS_LABEL, COMMENTS_COLUMNS, tokensSeed, tokensTablePda, TOKENS_LABEL, TOKENS_COLUMNS } from "../feed.js";

const RPC = process.env.RPC || "https://api.devnet.solana.com";
const owner = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(process.argv[2], "utf8"))));
setRpcUrl(RPC);
const connection = new Connection(RPC, "confirmed");

if (!(await connection.getAccountInfo(dbRootPda))) {
  const ix = contract.initializeDbRootInstruction(
    contract.createInstructionBuilder(),
    { db_root: dbRootPda, signer: owner.publicKey, system_program: SystemProgram.programId },
    { db_root_id: Buffer.from(dbRootSeed) },
  );
  const sig = await sendAndConfirmTransaction(connection, new Transaction().add(ix), [owner], { commitment: "confirmed" });
  console.log("db_root created", dbRootPda.toBase58(), sig);
} else console.log("db_root exists", dbRootPda.toBase58());

for (const [seed, pda, label, columns] of [
  [feedSeed, feedTablePda, FEED_LABEL, FEED_COLUMNS],
  [soltubeSeed, soltubeTablePda, SOLTUBE_LABEL, SOLTUBE_COLUMNS],
  [commentsSeed, commentsTablePda, COMMENTS_LABEL, COMMENTS_COLUMNS],
  [tokensSeed, tokensTablePda, TOKENS_LABEL, TOKENS_COLUMNS],
]) {
  if (await connection.getAccountInfo(pda)) { console.log(label, "table exists", pda.toBase58()); continue; }
  const sig = await writer.createTable(connection, owner, dbRootSeed, seed, label, columns, ID_COL, [], undefined, []);
  console.log(label, "table created", pda.toBase58(), sig);
}
