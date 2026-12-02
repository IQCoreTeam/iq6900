import { contract, constants } from "@iqlabs-official/solana-sdk";
// cost.js - funding budget for one inscription, including retry headroom.
// getAccountRent quotes only the missing or undersized inscription accounts.
// A conservative default is used before that quote; excess funding is swept
// back after the write.
const TX_FEE = 5000; // lamports per signature
const CHUNK_BYTES = 3600; // v1 chunk payload budget (SDK constants CHUNK_SIZE_V1)
const ACCOUNT_OVERHEAD = 128; // Solana account header bytes
const SESSION_SPACE = 94; // session PDA rent budget bytes; overshoot sweeps back
const USER_STATE_SPACE = 8 + 32 + 4 + 1000 + 4 + 90 + 8;
// SIMD-0437 fallback (5,080 lamports/byte) before live RPC rent is observed.
const FALLBACK_LAMPORTS_PER_BYTE = 5080;
const INIT_RENT_BYTES =
  constants.CODE_ACCOUNT_SPACE + constants.USER_INVENTORY_SPACE + USER_STATE_SPACE + 3 * ACCOUNT_OVERHEAD;
// Headroom for fee variance + orphaned retry sessions (swept back after the
// write). Each congested retry parks a session's rent in a dead session.
const MARGIN = 10000000;

// Live Solana rent baseline, refreshed from getMinimumBalanceForRentExemption.
// A system account may not sit at 0 < balance < rent-exempt minimum; both the
// burner fee-payer floor and the funding wallet floor track this live minimum.
let rentMin = ACCOUNT_OVERHEAD * FALLBACK_LAMPORTS_PER_BYTE;
let sessionRent = (SESSION_SPACE + ACCOUNT_OVERHEAD) * FALLBACK_LAMPORTS_PER_BYTE;
let initRent = INIT_RENT_BYTES * FALLBACK_LAMPORTS_PER_BYTE;
const rentCache = new WeakMap();
const RENT_TTL_MS = 5 * 60 * 1000;

export async function getRentMin(connection) {
  if (!connection || typeof connection.getMinimumBalanceForRentExemption !== "function") return rentMin;
  const cached = rentCache.get(connection);
  if (cached && Date.now() - cached.at < RENT_TTL_MS) {
    rentMin = cached.rentMin;
    sessionRent = cached.sessionRent;
    initRent = cached.initRent;
    return rentMin;
  }
  try {
    const [min, session] = await Promise.all([
      connection.getMinimumBalanceForRentExemption(0),
      connection.getMinimumBalanceForRentExemption(SESSION_SPACE),
    ]);
    if (Number.isFinite(min) && min > 0 && Number.isFinite(session) && session > 0) {
      rentMin = min;
      sessionRent = session;
      initRent = Math.ceil((min * INIT_RENT_BYTES) / ACCOUNT_OVERHEAD);
      rentCache.set(connection, { rentMin, sessionRent, initRent, at: Date.now() });
    }
  } catch {
    // Keep last observed live rent or SIMD-0437 fallback if baseline lookup fails.
  }
  return rentMin;
}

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

export function estimateCost(byteLength, { accountRent = initRent } = {}) {
  const chunks = Math.max(1, Math.ceil(byteLength / CHUNK_BYTES));
  const network = (chunks + 2) * TX_FEE; // chunks + create-session + finalize
  const codeInFee = writeFee(chunks, byteLength);
  const rent = sessionRent + accountRent;
  const total = network + codeInFee + rent + rentMin + MARGIN;
  return { chunks, network, codeInFee, rent, total };
}

// Upload time on the default public RPC: ~0.2 s per KB, measured on mainnet
// for 64KB-512KB session writes. Larger files are an extrapolation.
export const estimateSeconds = (byteLength) => Math.ceil(byteLength / 1024 * 0.2);

export async function getAccountRent(connection, publicKey) {
  // UserState includes the discriminator, owner, two bounded vectors and counter.
  const accounts = [
    [contract.getCodeAccountPda(publicKey), constants.CODE_ACCOUNT_SPACE],
    [contract.getUserInventoryPda(publicKey), constants.USER_INVENTORY_SPACE],
    [contract.getUserPda(publicKey), USER_STATE_SPACE],
  ];
  const existing = await connection.getMultipleAccountsInfo(accounts.map(([address]) => address));
  for (const account of existing) {
    if (account && !account.owner.equals(contract.PROGRAM_ID)) throw new Error("unexpected inscription account owner");
  }
  const [rents] = await Promise.all([
    Promise.all(accounts.map(async ([, size], i) => {
      const account = existing[i];
      if (account && account.data.length >= size) return 0;
      const rent = await connection.getMinimumBalanceForRentExemption(size);
      return Math.max(0, rent - (account?.lamports || 0));
    })),
    getRentMin(connection),
  ]);
  return rents.reduce((total, rent) => total + rent, 0);
}
