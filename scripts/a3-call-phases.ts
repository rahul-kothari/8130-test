/**
 * A3 — Call phases: partial commit, within-phase atomicity, cross-phase skip.
 *  
 * calls takes in batch of batches. Each batch is atomic, 
 * but if one batch fails, all subsequent ones skip. 
 * But prior ones stay committed
 * 
 * PSA:  FOOTGUN: account_changes and calls succeed INDEPENDENTLY. A combined tx can
 * report FAILED (receipt.status 0x0 / allPhasesSucceeded false) while the account
 * change (delegation) actually applied — so receipt.status is NOT a reliable check
 * for account changes; verify by reading on-chain state. (Demo at the end.) 
 * */ 


//
// ONE 8130 tx, THREE ordered call phases:
//   phase 0  approve(self,150) -> transferFrom(self -> A, 100) -> approve(self,0)
//   phase 1  send 0.01 ETH -> B    AND    transfer 10_000 USDV -> B  (INSUFFICIENT)
//   phase 2  transfer 50 USDV -> C
//
// Expected: phase 0 passes, phase 1 revert, phase 2 skipped. 
// Top-level receipt.status reads FAILED
// even though phase 0 stuck -> receipt.status is a lossy summary; 
// phaseStatuses: [0x1, 0x0,0x0]
//
// Notes:
// - The account approves ITSELF as spender so a single sender can exercise
//   approve -> transferFrom -> removeApproval in one batch. Contrived, but
//   self-contained (no second party has to pre-approve us).
// - phase 1 is value-bearing (ETH), so viem collapses it into ONE executeBatch
//   self-call; the token revert reverts executeBatch -> the whole phase.
// - gas is hardcoded: estimateGas8130 would REVERT on the deliberately-failing
//   phase (an 8130 estimate surfaces phase reverts).

import {
  encodeFunctionData, erc20Abi, formatUnits, parseEther, parseUnits,
  type Address, type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  allPhasesSucceeded, sendCalls8130, toEoa8130Account, waitForTransactionReceipt8130,
} from "viem/experimental/eip8130";
import { client, USDV } from "../lib/chain.ts";
import { drip } from "../lib/faucet.ts";
import { createSmartAccount, eth, fund, impl, sleep } from "../lib/aa.ts";

const usdv = (n: number) => parseUnits(String(n), 6);
const fmtU = (wei: bigint) => `${formatUnits(wei, 6)} USDV`;
const bal = (a: Address) => client.readContract({ address: USDV, abi: erc20Abi, functionName: "balanceOf", args: [a] });
const allowance = (o: Address, s: Address) => client.readContract({ address: USDV, abi: erc20Abi, functionName: "allowance", args: [o, s] });
const enc = (fn: "approve" | "transfer" | "transferFrom", args: readonly unknown[]): { to: Address; data: Hex } =>
  ({ to: USDV, data: encodeFunctionData({ abi: erc20Abi, functionName: fn, args: args as never }) });

// Fresh throwaway recipients — we only need their addresses to observe balances.
const A = privateKeyToAccount(generatePrivateKey()).address;
const B = privateKeyToAccount(generatePrivateKey()).address;
const C = privateKeyToAccount(generatePrivateKey()).address;

console.log("=== A3: call phases — partial commit / atomic phase / skip ===");

// 1) Fresh CREATE2 smart account (deployed + ETH-funded), then faucet it USDV.
const { account } = await createSmartAccount(privateKeyToAccount(generatePrivateKey()));
console.log("account          :", account.address);
await drip(account.address, "usdv").catch((e) => console.warn("  usdv drip:", e.message));
let acctUsdv = 0n;
for (let i = 0; i < 12 && acctUsdv < usdv(1000); i++) { await sleep(1500); acctUsdv = await bal(account.address); }
console.log("account USDV     :", fmtU(acctUsdv));
if (acctUsdv < usdv(100)) throw new Error(`need >=100 USDV for phase 0, have ${fmtU(acctUsdv)} — faucet may be rate-limited, retry`);

// 2) Three ordered phases.
const phases = [
  [ enc("approve",      [account.address, usdv(150)]),
    enc("transferFrom", [account.address, A, usdv(100)]),
    enc("approve",      [account.address, 0n]) ],                  // phase 0 — should COMMIT
  [ { to: B, value: parseEther("0.001") },
    enc("transfer",     [B, usdv(10_000)]) ],                      // phase 1 — should REVERT (10k > balance)
  [ enc("transfer",     [C, usdv(50)]) ],                          // phase 2 — should be SKIPPED
];

// 3) Send — hardcoded gas (see header note).
const hash = await sendCalls8130(client, { account, calls: phases, nonceKey: 0n, gas: 2_000_000n });
const receipt = await waitForTransactionReceipt8130(client, { hash });

console.log("\ntx hash          :", hash);
console.log("receipt.status   :", receipt.status, "  <- TOP-LEVEL summary");
console.log("phaseStatuses    :", receipt.eip8130.phaseStatuses, "  <- [0]commit [1]revert [2]skip");
console.log("allPhasesSucceeded:", allPhasesSucceeded(receipt.eip8130));

// 4) On-chain state AFTER a tx that reads FAILED.
const [uA, uB, uC, uAcct, ethB, allow] = await Promise.all([
  bal(A), bal(B), bal(C), bal(account.address),
  client.getBalance({ address: B }), allowance(account.address, account.address),
]);
const ok = (b: boolean) => (b ? "OK" : "!! UNEXPECTED");
console.log(`\n--- on-chain state (tx status was ${receipt.status}) ---`);
console.log(`phase0  A USDV     : ${fmtU(uA)}   ${ok(uA === usdv(100))}  (committed despite FAILED tx)`);
console.log(`phase0  allowance  : ${fmtU(allow)}   ${ok(allow === 0n)}  (removeApproval stuck)`);
console.log(`phase1  B ETH      : ${eth(ethB)}   ${ok(ethB === 0n)}  (rolled back w/ phase-mate)`);
console.log(`phase1  B USDV     : ${fmtU(uB)}   ${ok(uB === 0n)}  (reverted)`);
console.log(`phase2  C USDV     : ${fmtU(uC)}   ${ok(uC === 0n)}  (never ran)`);
console.log(`final   acct USDV  : ${fmtU(uAcct)}   (1000 - 100 = 900 expected)`);

// ---- INDEPENDENCE DEMO (moved from A1): account-changes and calls succeed SEPARATELY ----
// Fresh bare EOA. ONE tx attempting BOTH: delegate (an account change) + a call
// guaranteed to revert (transfer >> balance). The call phase reverts, so the receipt
// reads FAILED — yet the delegation STILL applies. => neither receipt.status nor
// phaseStatuses says whether an account change happened; verify by reading code.
console.log("\n=== INDEPENDENCE DEMO: delegate + a reverting call in ONE tx ===");
const demoSigner = privateKeyToAccount(generatePrivateKey());
const demo = toEoa8130Account(demoSigner);
const dbal = await fund(demo.address, { min: parseEther("0.005") });
console.log("demo EOA         :", demo.address, "| funded", eth(dbal));
if (dbal === 0n) {
  console.log("=> funder/faucet didn't fund the demo EOA (cooldown/lag) — re-run to retry.");
} else {
  const demoHash = await sendCalls8130(client, {
    account: demo,
    accountChanges: [demo.delegate(impl)],                            // account change (should stick)
    calls: [{ to: demoSigner.address, value: parseEther("100000") }], // reverts at execution (>> balance)
    nonceKey: 0n,
    gas: 500_000n,
  });
  console.log("demo tx          :", demoHash);
  const dr = await waitForTransactionReceipt8130(client, { hash: demoHash });
  console.log("demo tx status   :", dr.status, "| allPhasesSucceeded:", allPhasesSucceeded(dr.eip8130), "(call reverted → tx reads FAILED)");

  let dcode: `0x${string}` | undefined;
  for (let i = 0; i < 8 && (!dcode || dcode === "0x"); i++) { dcode = await client.getCode({ address: demo.address }); if (!dcode || dcode === "0x") await sleep(1500); }
  const delegated = dcode === `0xef0100${impl.slice(2).toLowerCase()}`;
  console.log("demo code AFTER  :", dcode, delegated ? "(delegated ✓)" : "(not delegated)");
  console.log(!allPhasesSucceeded(dr.eip8130) && delegated
    ? "=> INDEPENDENCE CONFIRMED: tx reports FAILED, yet the account was upgraded anyway — receipt.status ≠ account-change success."
    : "=> unexpected — inspect above");
}
