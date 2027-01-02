// free.js - the free path for a board post. The IQ Labs scribe server writes
// the row with one of its own wallets, so the visitor connects nothing and
// pays nothing; the row's author is that server wallet, shown as "anon".
// Whenever the server says no (treasury low, too busy, daily limit, file too
// big) or cannot be reached, the page falls back to the wallet flow.
const BASE = "https://apps.iqlabs.dev/scribe";

// Every wallet the scribe has ever written with. Only ever appended to, so
// old free posts keep their label if the server's wallets change.
const ANON = new Set([
  "7azUAyFJRrLgCtwLRpnyDxAtr57tw3ecP3XDzxttpkLP", "kgZyu3hVGErzJtrdZcqyrtQATy3V14T3bNPDcEV4i4j",
  "CyX9iWqUmgZ8oRoqNRiGzpS711cMe1K2FndmnigxjRsL", "ARfDhaxynoeBHZHAfNTsqDDGrpsfmyzax77Xru8QYtBz",
  "8eFC8yo1qxexJ13UgAaCuYXTawohKc92ArNeinfj4uqA", "5oVTmq3GEJ9YPw34yNGUJUS3GZX7s7J6aStjYAhV2RMG",
  "GdykSHv5yc6u2wsZ7xK2PS54YVzECn2vXCM4Eop7iwtn", "F3GtjAC1uQggbcAQ45psEUj5F8zAmpSuEFcETtu9VAQY",
  "98KKuHtKAtPuZ9wGJSEJ2jkxcXzVW8jwQyoqxvZSo6j7", "CAwJmN9gtigzjyoUfr9iDBxUibCVN36CiL9y4d1yZvhh",
]);
export const isAnon = (who) => ANON.has(who);

// { open, reason, maxBytes, dayPosts, dayBytes }: whether this visitor may
// write for free now, and the limits (bytes are of the row, files as base64).
// reason is "funds" | "busy" | "limit" when closed.
export async function freeStatus() {
  try { const res = await fetch(BASE + "/status"); if (res.ok) return await res.json(); } catch (e) {}
  return { open: false, reason: "busy", maxBytes: 0 };
}

// Writes { kind, body } and resolves to { sig, who } once it is on chain.
// A refusal throws an error carrying `refused` (the reason), so the caller can
// fall back to the wallet flow; nothing was written in that case.
export async function inscribeFree({ kind, body, onProgress }) {
  const started = await fetch(BASE + "/write", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kind, body }) })
    .then((res) => res.json()).catch(() => ({}));
  if (!started.job) throw Object.assign(new Error("the free path is closed"), { refused: started.reason || "busy" });
  for (;;) {
    await new Promise((r) => setTimeout(r, 1500));
    // The server keeps writing whatever happens to this tab's connection, so a
    // poll that fails is simply asked again.
    const res = await fetch(BASE + "/job?id=" + started.job).catch(() => null);
    if (!res) continue;
    const job = await res.json();
    if (job.sig) return { sig: job.sig, who: job.who };
    if (!res.ok || job.failed) throw new Error("the free write did not land");
    onProgress(job.pct);
  }
}
