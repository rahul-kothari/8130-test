// A1 — upgrade a funded EOA IN PLACE, then batch-send from it.
//
// The headline: upgrading an EOA to an 8130 smart account does NOT change its
// address. The catch we found on Vibenet: you can't delegate-AND-execute in a
// single 0x79 tx for a bare EOA — the calls revert while the delegation still
// applies (status 0x0 but code installed). So the upgrade is TWO steps:
//
//   TX1 — install the EIP-7702 delegation only:
//         accountChanges: [account.delegate(DefaultAccount)], calls: []
//         -> account address now has code 0xef0100…<impl> (a delegated smart account)
//
//   TX2 — transact through the upgraded account (no accountChanges):
//         a single atomic BATCH of multiple ETH transfers, authorized by the
//         EOA's implicit self-actor (raw 65-byte ecrecover sig — no config
//         init needed). Demonstrates native batching from an upgraded EOA.
//
// Workaround: estimateGas8130 currently false-rejects the delegation on Vibenet
// ("delegation cannot replace non-delegation code" on a provably-empty account),
// so we skip it and pass a fixed, generous gas. The send path accepts it fine.
import { createPublicClient, http, parseEther, formatEther } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import {
  toEoa8130Account,
  sendCalls8130,
  waitForTransactionReceipt8130,
  allPhasesSucceeded,
  getEip8130Deployment,
} from "viem/experimental/eip8130";

const RPC_URL = "https://rpc.vibes.base.org";
const chainId = 84538453;
const client = createPublicClient({
  chain: { id: chainId, name: "vibenet", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [RPC_URL] } } },
  transport: http(RPC_URL),
});
const impl = getEip8130Deployment(chainId).accounts.default;

// Fresh EOA each run (self-contained). Print the key so the upgraded account
// can be reused (e.g. as the A2 key-rotation subject).
const pk = generatePrivateKey();
const signer = privateKeyToAccount(pk);
const account = toEoa8130Account(signer);
console.log("account (== EOA) :", account.address);
console.log("private key      :", pk, "(save to reuse this upgraded account)");

// Three fresh plain-EOA recipients for the batch, each a distinct amount so we
// can verify per-recipient delivery.
const recipients = [
  { addr: privateKeyToAccount(generatePrivateKey()).address, value: parseEther("0.01") },
  { addr: privateKeyToAccount(generatePrivateKey()).address, value: parseEther("0.015") },
  { addr: privateKeyToAccount(generatePrivateKey()).address, value: parseEther("0.02") },
];

// Fund the account, then poll until the faucet drip lands.
await fetch("https://vibes.base.org/api/vibenet/faucet/drip", {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ address: account.address }),
});
let bal = 0n;
for (let i = 0; i < 15 && bal === 0n; i++) { bal = await client.getBalance({ address: account.address }); if (bal === 0n) await new Promise(r => setTimeout(r, 1000)); }
console.log("funded           :", formatEther(bal), "ETH");
console.log("code BEFORE      :", (await client.getCode({ address: account.address })) ?? "0x (bare EOA)");

// ---- TX1: install the delegation ONLY (no calls) ----
console.log("\n=== TX1: delegate only (upgrade the account) ===");
const hash1 = await sendCalls8130(client, {
  account,
  accountChanges: [account.delegate(impl)],
  calls: [],
  nonceKey: 0n,   // ordered/sequenced channel (admin actor)
  gas: 500_000n,  // fixed — skipping estimateGas8130 (see header)
});
console.log("tx1 hash         :", hash1);
const r1 = await waitForTransactionReceipt8130(client, { hash: hash1 });
console.log("tx1 status       :", r1.status, "| allPhasesSucceeded:", allPhasesSucceeded(r1));

// Reads lag the receipt ~1 block — poll for the installed code.
let code: `0x${string}` | undefined;
for (let i = 0; i < 8 && (!code || code === "0x"); i++) { code = await client.getCode({ address: account.address }); if (!code || code === "0x") await new Promise(r => setTimeout(r, 1500)); }
console.log("code AFTER tx1   :", code, code === `0xef0100${impl.slice(2).toLowerCase()}` ? "(7702 designator -> DefaultAccount)" : "");

// ---- TX2: multi-recipient atomic BATCH through the upgraded account ----
console.log("\n=== TX2: atomic batch of 3 transfers (no accountChanges) ===");
const before = await Promise.all(recipients.map(r => client.getBalance({ address: r.addr })));
const hash2 = await sendCalls8130(client, {
  account,
  calls: recipients.map(r => ({ to: r.addr, value: r.value })), // flat list = one atomic phase
  nonceKey: 0n,
  gas: 500_000n,  // fixed — skipping estimateGas8130
});
console.log("tx2 hash         :", hash2);
const r2 = await waitForTransactionReceipt8130(client, { hash: hash2 });
console.log("tx2 status       :", r2.status, "| allPhasesSucceeded:", allPhasesSucceeded(r2));

// Poll until all recipients reflect their transfer (balance reads lag ~1 block).
let after = before;
for (let i = 0; i < 8 && after.some((b, j) => b === before[j]); i++) {
  after = await Promise.all(recipients.map(r => client.getBalance({ address: r.addr })));
  if (after.some((b, j) => b === before[j])) await new Promise(r => setTimeout(r, 1500));
}

console.log("\n--- RESULTS ---");
console.log("address unchanged       :", account.address === signer.address);
console.log("delegated (code present):", !!code && code !== "0x");
let allDelivered = true;
recipients.forEach((r, j) => {
  const delta = after[j] - before[j];
  const ok = delta === r.value;
  allDelivered &&= ok;
  console.log(`recipient ${r.addr}: +${formatEther(delta)} ETH ${ok ? "✓" : "✗ expected " + formatEther(r.value)}`);
});
console.log(allPhasesSucceeded(r2) && allDelivered ? "\nA1 OK — upgraded in place + batched 3 transfers" : "\nA1: something off, inspect above");
