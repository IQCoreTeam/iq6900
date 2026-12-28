import { contract, constants, getSenderUrl } from "@iqlabs-official/solana-sdk";
// cost.js - funding budget for one inscription, including retry headroom.
// getAccountRent quotes only the missing or undersized inscription accounts.
// A conservative default is used before that quote; excess funding is swept
// back after the write.
const TX_FEE = 5000; // lamports per signature
const CHUNK_BYTES = 3600; // v1 chunk payload budget (SDK constants CHUNK_SIZE_V1)
// Rent is a rate per byte of account space plus a 128-byte header. The chain
// has changed that rate before (6960 lamports until it fell in 2026), so it is
// read once per page by syncRent. Until then the old, higher rate is assumed:
// whatever is budgeted above the real rent is swept back after the write.
let rentPerByte = 6960;
const rentFor = (bytes) => (bytes + 128) * rentPerByte;
export async function syncRent(connection) {
  rentPerByte = await connection.getMinimumBalanceForRentExemption(0) / 128;
}
// The least a funded account may hold. The burner pays the fees, so after the
// finalize it must hold either nothing or this much; it is reserved up front
// (and swept back), or a finalize that spends down to dust is rejected in
// preflight as "account (0) with insufficient funds for rent".
export const rentFloor = () => rentFor(0);
const SESSION_BYTES = 46; // the session account a 10+ chunk upload passes through
// UserState includes the discriminator, owner, two bounded vectors and counter.
const ACCOUNT_BYTES = [constants.CODE_ACCOUNT_SPACE, constants.USER_INVENTORY_SPACE, 8 + 32 + 4 + 1000 + 4 + 90 + 8];
// Headroom for fee variance + orphaned retry sessions (swept back after the
// write). Each congested retry parks a session's rent in a dead session.
const MARGIN = 10000000;

// On-chain write fee charged by the program at finalize, per upload method
// (program constants, verified against mainnet transfers to the fee receiver):
// direct (1 chunk) 0.001 SOL, linked-list (2-9 chunks) 0.003 SOL,
// session (10+ chunks) 0.005 SOL. The old flat 0.0005 assumption underfunded
// big writes by up to 0.0045 SOL, which is exactly why 36KB+ inscriptions
// died at finalize while small posts sailed through.
function writeFee(chunks, byteLength) {
  if (chunks >= 10) return 5000000;
  // a single chunk near the 3.6KB cap can still overflow the 3.4KB inline
  // metadata budget and fall to the linked-list path, so only clearly-inline
  // sizes get the direct fee
  if (chunks === 1 && byteLength <= 3000) return 1000000;
  return 3000000;
}

// accountRent is the quote from getAccountRent; without one, the rent of a
// wallet's first inscription (all three accounts) is assumed.
export function estimateCost(byteLength, { accountRent = ACCOUNT_BYTES.reduce((sum, bytes) => sum + rentFor(bytes), 0) } = {}) {
  const chunks = Math.max(1, Math.ceil(byteLength / CHUNK_BYTES));
  const network = (chunks + 2) * TX_FEE; // chunks + create-session + finalize
  const codeInFee = writeFee(chunks, byteLength);
  const rent = rentFor(SESSION_BYTES) + accountRent;
  const total = network + codeInFee + rent + rentFloor() + MARGIN;
  return { chunks, network, codeInFee, rent, total };
}

// Upload time per KB, measured on mainnet. Through the IQ sender a 1 MB write
// took 25 s; on the public RPC alone, 64KB-512KB session writes ran ~0.2 s per
// KB. Larger files are an extrapolation.
export const estimateSeconds = (byteLength) => Math.ceil(byteLength / 1024 * (getSenderUrl() ? 0.03 : 0.2));

export async function getAccountRent(connection, publicKey) {
  const accounts = [contract.getCodeAccountPda(publicKey), contract.getUserInventoryPda(publicKey), contract.getUserPda(publicKey)]
    .map((address, i) => [address, ACCOUNT_BYTES[i]]);
  const existing = await connection.getMultipleAccountsInfo(accounts.map(([address]) => address));
  const rents = await Promise.all(accounts.map(async ([, size], i) => {
    const account = existing[i];
    if (account && !account.owner.equals(contract.PROGRAM_ID)) throw new Error("unexpected inscription account owner");
    if (account && account.data.length >= size) return 0;
    const rent = await connection.getMinimumBalanceForRentExemption(size);
    return Math.max(0, rent - (account?.lamports || 0));
  }));
  return rents.reduce((total, rent) => total + rent, 0);
}
