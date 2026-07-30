import { createPublicClient, http, defineChain } from "viem";

export const vibenet = defineChain({
  id: 84538453,
  name: "vibenet",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: ["https://rpc.vibes.base.org"] } },
});

export const PAYER_URL = "https://api.vibes.base.org/api/vibenet/account/payer";

// From /api/vibenet/faucet/status — faucet drips 0.1 ETH / 1000 USDV, 10s cooldown.
export const USDV = "0x81a6C7626Ce9EbC3f4Bf898CBaa5599e993652a0" as const; // 6 decimals
export const NFV = "0x0848FaFBA3E62699C2CfecB5f506c82079E88dC0" as const;

export const client = createPublicClient({ chain: vibenet, transport: http() });
