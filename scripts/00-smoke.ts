// Toolchain sanity check, not an experiment. Self-paid path: create a smart
// account, faucet-fund it, then deploy+batch in one 0x79 tx. We explicitly
// request the ORDERED (sequenced) nonce channel (nonceKey: 0n) — permitted for
// admin actors since fork commit 467aeee — which sidesteps the nonce-free
// expiring path whose short (10s) expiry loses to Vibenet clock skew and
// surfaces as a misleading "transaction type not supported".
// Re-run at the start of every session (Vibenet is ephemeral).
import { parseEther, formatEther } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import {
  newSmartAccount8130,
  sendCalls8130,
  estimateGas8130,
  waitForTransactionReceipt8130,
  allPhasesSucceeded,
} from "viem/experimental/eip8130";
import { client } from "../lib/chain.ts";
import { accountConfig, impl, vibenetCommit } from "../lib/aa.ts";
import { fund } from "../lib/fund.ts";

console.log("vibenet build:", vibenetCommit, "| accountConfiguration:", accountConfig);

// 1) Signer is a LocalAccount (NOT key.k1 — that builds an actor identity).
const signer = privateKeyToAccount(generatePrivateKey());
// Addresses passed explicitly: the fork's defaults are the stale canonical ones.
const account = newSmartAccount8130({ signer, accountConfigAddress: accountConfig, implementation: impl });
console.log("counterfactual address:", account.address);

// 2) Fund via the shared funder (falls back to the faucet). See lib/fund.ts.
const balance = await fund(account.address, { min: parseEther("0.005") });
console.log("funded balance:", formatEther(balance), "ETH");
if (balance === 0n) throw new Error("SMOKE FAIL: could not fund the account");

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
