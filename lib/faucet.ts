// Undocumented faucet API, reverse-engineered from vibes.base.org/faucet bundle.
// POST {address} to /drip (ETH), /drip-usdv (test stable), /drip-nfv (NFT).
const BASE = "https://vibes.base.org/api/vibenet/faucet";

export async function drip(
  address: string,
  token: "eth" | "usdv" | "nfv" = "eth",
): Promise<unknown> {
  const path = token === "eth" ? "drip" : `drip-${token}`;
  const res = await fetch(`${BASE}/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ address }),
  });
  const body = await res.json().catch(() => res.text());
  if (!res.ok) throw new Error(`faucet ${path} ${res.status}: ${JSON.stringify(body)}`);
  return body;
}
