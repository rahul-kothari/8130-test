// One-time: create a shared funder EOA (a gas tank), faucet it up, and print the
// FUNDER_KEY line to paste into .env. After that, scripts fund fresh EOAs from it
// via lib/fund.ts (instant transfers), falling back to the faucet if it's unset or
// drained (e.g. after a Vibenet reset). Re-run to mint a new funder / top up.
import { formatEther, parseEther } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { client } from "../lib/chain.ts";
import { drip } from "../lib/faucet.ts";

const TARGET = parseEther("0.5"); // ~10 fundings at 0.05 each
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const pk = generatePrivateKey();
const funder = privateKeyToAccount(pk);
console.log("funder address :", funder.address);
console.log("target         :", formatEther(TARGET), "ETH (0.1 per drip, ~10s cooldown)\n");

let bal = 0n;
let stale = 0;
for (let i = 0; i < 20 && bal < TARGET && stale < 2; i++) {
  const prev = bal;
  await drip(funder.address).catch((e) => console.log("  drip error:", (e as Error).message));
  for (let j = 0; j < 8 && bal <= prev; j++) { bal = await client.getBalance({ address: funder.address }); if (bal <= prev) await sleep(2000); }
  console.log(`  drip ${i + 1}: ${formatEther(bal)} ETH`);
  stale = bal > prev ? 0 : stale + 1;
}

console.log("\nfunder balance :", formatEther(bal), "ETH");
if (bal === 0n) {
  console.log("=> faucet gave nothing (rate-limited/down) — try again shortly.");
} else {
  console.log("\n=== add this line to .env (throwaway devnet key) ===");
  console.log(`FUNDER_KEY=${pk}`);
}
