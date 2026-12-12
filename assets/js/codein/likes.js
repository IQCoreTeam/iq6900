// likes.js - SolTube likes. They live off chain in the soltube-likes service:
// a like needs "once per wallet", a count and an undo, which rows on chain
// cannot give. The wallet signs one login message; the token it buys is kept
// in this browser, so the likes after it are plain clicks.
const BASE = "https://gateway.iqlabs.dev/soltube-likes";
const SESSION_KEY = "iq6900_soltube_likes";

// { likes: {src: n}, liked: [src] } for up to 200 videos. `wallet` may be null.
export async function readLikes(videos, wallet) {
  if (!videos.length) return { likes: {}, liked: [] };
  const res = await fetch(BASE + "/likes?videos=" + videos.join(",") + (wallet ? "&wallet=" + wallet : ""));
  if (!res.ok) throw new Error("likes unavailable");
  return res.json();
}

async function tokenOf(wallet, signMessage) {
  let kept = null;
  try { kept = JSON.parse(localStorage.getItem(SESSION_KEY)); } catch (e) {}
  if (kept && kept.wallet === wallet && kept.expires > Date.now() + 60_000) return kept.token;
  const issued = Date.now();
  const signature = await signMessage(new TextEncoder().encode("SolTube likes\nwallet: " + wallet + "\nissued: " + issued));
  const res = await fetch(BASE + "/session", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ wallet, issued, signature: btoa(String.fromCharCode(...signature)) }) });
  const out = await res.json();
  if (!res.ok) throw new Error(out.error || "could not log in for likes");
  try { localStorage.setItem(SESSION_KEY, JSON.stringify({ wallet, token: out.token, expires: out.expires })); } catch (e) {}
  return out.token;
}

// Like (`on`) or take back a like. signMessage(bytes) -> signature bytes is
// asked for only when this browser holds no live login for `wallet`.
// Returns { likes, liked } as the service now counts them.
export async function setLike(video, on, wallet, signMessage) {
  const send = async () => fetch(BASE + "/like", { method: on ? "POST" : "DELETE",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + await tokenOf(wallet, signMessage) }, body: JSON.stringify({ video }) });
  let res = await send();
  if (res.status === 401) { localStorage.removeItem(SESSION_KEY); res = await send(); } // a stale token: log in once more
  const out = await res.json();
  if (!res.ok) throw new Error(out.error || "like failed");
  return out;
}
