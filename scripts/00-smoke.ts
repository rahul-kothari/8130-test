// Toolchain sanity check, not an experiment. Self-paid path: create a smart
// account, faucet-fund it, then deploy+batch in one 0x79 tx. We explicitly
// request the ORDERED (sequenced) nonce channel (nonceKey: 0n) — permitted for
// admin actors since fork commit 467aeee — which sidesteps the nonce-free
// expiring path whose short (10s) expiry loses to Vibenet clock skew and
// surfaces as a misleading "transaction type not supported".
// Re-run at the start of every session (Vibenet is ephemeral).
import { createPublicClient, http, parseEther, formatEther } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import {
  newSmartAccount8130,
  sendCalls8130,
  estimateGas8130,
  waitForTransactionReceipt8130,
  allPhasesSucceeded,
} from "viem/experimental/eip8130";

const RPC_URL = "https://rpc.vibes.base.org";
const client = createPublicClient({
  chain: {
    id: 84538453,
    name: "vibenet",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [RPC_URL] } },
  },
  transport: http(RPC_URL),
});

// 1) Signer is a LocalAccount (NOT key.k1 — that builds an actor identity).
const signer = privateKeyToAccount(generatePrivateKey());
const account = newSmartAccount8130({ signer });
console.log("counterfactual address:", account.address);

// 2) Fund via faucet, then poll until the balance actually lands (~1 block).
await fetch("https://vibes.base.org/api/vibenet/faucet/drip", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ address: account.address }),
});
let balance = 0n;
for (let i = 0; i < 15 && balance === 0n; i++) {
  balance = await client.getBalance({ address: account.address });
  if (balance === 0n) await new Promise((r) => setTimeout(r, 1000));
}
console.log("funded balance:", formatEther(balance), "ETH");
if (balance === 0n) throw new Error("SMOKE FAIL: faucet did not fund the account");

// 3) First tx deploys the account AND runs the batch atomically (self-paid).
const calls = [{ to: account.address, value: parseEther("0") }];
const gas = await estimateGas8130(client, {
  sender: account.address,
  accountChanges: [account.createChange],
  calls: [calls],
});
console.log("estimated gas:", gas);

const hash = await sendCalls8130(client, {
  account,
  accountChanges: [account.createChange],
  calls,
  nonceKey: 0n, // ordered/sequenced channel (expiry-free) — avoids the nonce-free red herring
  gas: (gas * 120n) / 100n,
});
console.log("tx hash:", hash);

const receipt = await waitForTransactionReceipt8130(client, { hash });
console.log("status:", receipt.status, "gasUsed:", receipt.gasUsed);
if (!allPhasesSucceeded(receipt)) throw new Error("SMOKE FAIL: a phase reverted");

// Reads lag the receipt by ~1 block (~2s) — poll before asserting deploy.
let code: `0x${string}` | undefined;
for (let i = 0; i < 8 && !code; i++) {
  code = await client.getCode({ address: account.address });
  if (!code) await new Promise((r) => setTimeout(r, 1500));
}
console.log("code at account:", code ? `${(code.length - 2) / 2} bytes (deployed)` : "none");
if (!code) throw new Error("SMOKE FAIL: account did not deploy");
console.log("SMOKE OK");
