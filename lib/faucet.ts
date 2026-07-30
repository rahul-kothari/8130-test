// Undocumented faucet API, reverse-engineered from the chain.base.org/vibenet
// faucet bundle. POST {address} to /drip (ETH), /drip-usdv (test stable),
// /drip-nfv (NFT). Moved off vibes.base.org on ~2026-07-30 — the old host 302s to
// a landing page, so `redirect: "error"` below turns the next host move into a
// throw instead of a "successful" drip that funds nothing.
const BASE = "https://api.vibes.base.org/api/vibenet/faucet";

export async function drip(
  address: string,
  token: "eth" | "usdv" | "nfv" = "eth",
): Promise<unknown> {
  const path = token === "eth" ? "drip" : `drip-${token}`;
  const res = await fetch(`${BASE}/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ address }),
    redirect: "error",
  });
  const body = await res.json().catch(() => res.text());
  if (!res.ok) throw new Error(`faucet ${path} ${res.status}: ${JSON.stringify(body)}`);
  return body;
}
