// A6.1 Inc 1 — policy wire format + commitment cross-check (READ-ONLY).
//
// The session-key design stores NO rules on-chain: the account config holds only
// policyData = manager(20) || commitment(32), and the full config is supplied in
// calldata at execute time, where the manager recomputes the commitment and
// requires it to equal the signed one. This script proves the two halves agree —
// viem's offline `commitmentOf` vs the DEPLOYED PolicyManager's — and measures
// what the design costs on the wire: policyConfig bytes grow with the ruleset,
// the stored 52 B stays constant, and the session key re-transmits the whole
// config in EVERY tx (vs a 68 B direct call). All eth_call/pure — safe to run
// despite the node/contract mismatch (config ops blocked; see FEEDBACK.md).
import { concat, encodeFunctionData, parseAbi, size, type Address, type Hex } from "viem";
import {
  defineSessionPolicy,
  encodeSessionPolicyConfig,
  policyManagerAbi,
} from "viem/experimental/eip8130";
import { client, USDV } from "../lib/chain.ts";
import { deployment, nodeConfigMismatch, vibenetCommit } from "../lib/deployment.ts";

const manager = deployment.policies.manager;
const sessionPolicy = deployment.policies.sessionPolicy;

console.log("vibenet build :", vibenetCommit);
console.log("manager       :", manager);
console.log("sessionPolicy :", sessionPolicy);
if (nodeConfigMismatch) console.log("(node/contract mismatch active — read-only run, no config ops)");

// A counterfactual account address is fine: commitmentOf is pure over its inputs.
const ACCOUNT = "0x1111111111111111111111111111111111111111" as Address;
const VALID_UNTIL = 1_790_000_000n; // fixed expiry so runs are reproducible
const TRANSFER = "0xa9059cbb" as Hex; // transfer(address,uint256)
const addr = (i: number): Address => `0x${i.toString(16).padStart(40, "0")}` as Address;
const RECIPIENT = addr(0xbeef);

// The same policy at three sizes. M is A6.2's real trading-key policy.
const configs: [string, Hex][] = [
  ["S (no rules)", encodeSessionPolicyConfig({})],
  ["M (100 USDV/wk + transfer-only + 1 recipient)", encodeSessionPolicyConfig({
    tokenLimits: [{ token: USDV, limit: 100_000_000n, period: 604_800n }],
    callScopes: [{ target: USDV, selectorRules: [{ selector: TRANSFER, recipients: [RECIPIENT] }] }],
  })],
  ["L (same + 50-recipient allowlist)", encodeSessionPolicyConfig({
    tokenLimits: [{ token: USDV, limit: 100_000_000n, period: 604_800n }],
    callScopes: [{ target: USDV, selectorRules: [{ selector: TRANSFER, recipients: Array.from({ length: 50 }, (_, i) => addr(i + 1)) }] }],
  })],
];

// Baseline: the identical action sent directly by an admin actor (no policy).
const transferData = encodeFunctionData({
  abi: parseAbi(["function transfer(address,uint256) returns (bool)"]),
  args: [RECIPIENT, 1_000_000n], // 1 USDV
});
console.log("\ndirect admin call: { to: USDV, data: transfer(...) } =", size(transferData), "bytes calldata");

for (const [label, policyConfig] of configs) {
  const session = defineSessionPolicy({
    account: ACCOUNT, policy: sessionPolicy, manager, policyConfig, validUntil: VALID_UNTIL,
  });

  // The deployed manager recomputes the commitment from the same binding.
  const onchain = await client.readContract({
    address: manager, abi: policyManagerAbi, functionName: "commitmentOf",
    args: [{ account: ACCOUNT, policy: sessionPolicy, policyConfig, validAfter: 0, validUntil: Number(VALID_UNTIL), salt: 0n }],
  });

  // What the session key must send for the SAME 1-USDV transfer.
  const executeCall = session.executeCall({ target: USDV, value: 0n, data: transferData });

  // On-chain cost of just recomputing the commitment (lower bound on the per-tx
  // execution overhead; the full execute path needs a live actor — deferred).
  const commitGas = await client.estimateGas({
    to: manager,
    data: encodeFunctionData({
      abi: policyManagerAbi, functionName: "commitmentOf",
      args: [{ account: ACCOUNT, policy: sessionPolicy, policyConfig, validAfter: 0, validUntil: Number(VALID_UNTIL), salt: 0n }],
    }),
  });

  const policyData = concat([manager, session.commitment]); // what the account stores

  console.log(`\n--- ${label} ---`);
  console.log("policyConfig                :", size(policyConfig), "bytes");
  console.log("commitment (viem, offline)  :", session.commitment);
  console.log("commitment (manager, chain) :", onchain);
  console.log("MATCH                       :", session.commitment === onchain);
  console.log("stored policyData           :", size(policyData), "bytes  (manager 20 || commitment 32)");
  console.log("session-key calldata        :", size(executeCall.data), "bytes  (execute(binding, action) — every tx)");
  console.log("  = overhead vs direct call :", size(executeCall.data) - size(transferData), "bytes");
  console.log("eth_estimateGas commitmentOf:", commitGas, "gas");
}

// Same rules, different salt -> different commitment (distinct policy identity;
// this is how A6.2's rotation test will separate "same key, fresh budget").
const [, mConfig] = configs[1];
const salted = defineSessionPolicy({
  account: ACCOUNT, policy: sessionPolicy, manager, policyConfig: mConfig, validUntil: VALID_UNTIL, salt: 1n,
});
console.log("\nM with salt=1 (identical rules):", salted.commitment, "(differs from salt=0 above)");
