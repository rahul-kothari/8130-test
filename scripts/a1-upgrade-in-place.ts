/**
 * A1 — upgrade a funded EOA IN PLACE, then do account changes and 8130 tx from it.
 * 
 * Upgrading an EOA to an 8130 smart account does NOT change its address. 
 * You can't do a 8130 type tx in the same transaction that you are upgrading the EOA. 
 * This makes sense! because 0x79 tx type is wildly different:
   0x79 || rlp([
  1  chain_id,                    2  sender,        3  nonce_key,   4  nonce_sequence,
  5  expiry,                      6  max_priority_fee_per_gas,      7  max_fee_per_gas,
  8  gas_limit,                   9  account_changes,               10 calls,
  11 metadata,                    12 payer,          13 sender_auth, 14 payer_auth
])
 *
 * FOOTGUN: account_changes and calls succeed INDEPENDENTLY. A combined tx can
 * report FAILED (receipt.status 0x0 / allPhasesSucceeded false) while the account
 * change (delegation) actually applied — so receipt.status is NOT a reliable check
 * for account changes; verify by reading on-chain state. (Demo at the end.)
 */

//   TX1 — install the EIP-7702 delegation only:
//         accountChanges: [account.delegate(DefaultAccount)], calls: []
//         -> account address now has code 0xef0100…<impl> (a delegated smart account)
//
//   TX2 — transact through the upgraded account (no accountChanges):
//         a single atomic BATCH of multiple ETH transfers, authorized by the
//         EOA's implicit self-actor (raw 65-byte ecrecover sig — no config
//         init needed). Demonstrates native batching from an upgraded EOA.
//
//  TX 3, 4 -> INdependence demo (account_changes and calls succeed INDEPENDENTLY.)
//
// Workaround: estimateGas8130 currently false-rejects the delegation on Vibenet
// ("delegation cannot replace non-delegation code" on a provably-empty account),
// so we skip it and pass a fixed, generous gas. The send path accepts it fine.
import { parseEther, formatEther } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import {
  toEoa8130Account,
  sendCalls8130,
  waitForTransactionReceipt8130,
  allPhasesSucceeded,
} from "viem/experimental/eip8130";
import { client } from "../lib/chain.ts";
import { fund } from "../lib/fund.ts";
import { impl } from "../lib/aa.ts";

// Fresh EOA each run (self-contained).
const pk = generatePrivateKey();
const signer = privateKeyToAccount(pk);
const account = toEoa8130Account(signer);
console.log("account (== EOA) :", account.address);

// Three fresh plain-EOA recipients for the batch, each a distinct amount so we
// can verify per-recipient delivery.
const recipients = [
  { addr: privateKeyToAccount(generatePrivateKey()).address, value: parseEther("0.01") },
  { addr: privateKeyToAccount(generatePrivateKey()).address, value: parseEther("0.015") },
  { addr: privateKeyToAccount(generatePrivateKey()).address, value: parseEther("0.02") },
];

// Fund via the shared funder (falls back to the faucet). See lib/fund.ts.
const bal = await fund(account.address, { min: parseEther("0.05") });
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

// ---- INDEPENDENCE DEMO: account-changes and calls succeed SEPARATELY ----
// Fresh bare EOA. ONE tx that attempts BOTH: delegate (an account change) + a call
// that is guaranteed to revert (transfer >> balance). The call phase reverts, so
// the receipt reads FAILED — yet the delegation STILL applies (code installed).
// => receipt.status is NOT a reliable signal that an account change happened.
console.log("\n=== INDEPENDENCE DEMO: delegate + a reverting call in ONE tx ===");
const demoSigner = privateKeyToAccount(generatePrivateKey());
const demo = toEoa8130Account(demoSigner);
const dbal = await fund(demo.address, { min: parseEther("0.05") });
console.log("demo EOA         :", demo.address, "| funded", formatEther(dbal), "ETH");
if (dbal === 0n) {
  console.log("=> faucet didn't fund the demo EOA (cooldown/lag) — skipping demo; re-run to retry.");
} else {
  const demoHash = await sendCalls8130(client, {
    account: demo,
    accountChanges: [demo.delegate(impl)],                              // account change (should stick)
    calls: [{ to: demoSigner.address, value: parseEther("1000000") }],  // reverts at execution (>> balance)
    nonceKey: 0n,
    gas: 500_000n,
  });
  console.log("demo tx          :", demoHash);
  const dr = await waitForTransactionReceipt8130(client, { hash: demoHash });
  console.log("demo tx status   :", dr.status, "| allPhasesSucceeded:", allPhasesSucceeded(dr), "(call reverted → tx reads FAILED)");

  let dcode: `0x${string}` | undefined;
  for (let i = 0; i < 8 && (!dcode || dcode === "0x"); i++) { dcode = await client.getCode({ address: demo.address }); if (!dcode || dcode === "0x") await new Promise(r => setTimeout(r, 1500)); }
  const delegated = dcode === `0xef0100${impl.slice(2).toLowerCase()}`;
  console.log("demo code AFTER  :", dcode, delegated ? "(delegated ✓)" : "(not delegated)");
  console.log(!allPhasesSucceeded(dr) && delegated
    ? "=> INDEPENDENCE CONFIRMED: tx reports FAILED, yet the account was upgraded anyway — receipt.status ≠ account-change success."
    : "=> unexpected — inspect above");
}
