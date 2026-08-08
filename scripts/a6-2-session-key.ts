// A6.2 — DeFi session key: real spend, gas cost of a policy, and the attacks.
//
// Full lifecycle in one run (the session signer is ephemeral, so setup + use must
// share a process). Policy: <=100 USDV/week, only `transfer` on USDV, only to one
// allowlisted recipient, expiring in 7 days.
//
// Measures: (a) gas for the SAME transfer via session key vs directly by the admin
// — the execution half of "what does a policy cost per tx"; (b) whether policy
// violations REVERT or silently SKIP; (c) whether the protocol gate stops a session
// key from bypassing its manager.
import { parseEther, parseAbi, encodeFunctionData, formatUnits, size, parseEventLogs, type Hex } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import {
  actorScope, authorizeActor, key, defineSessionPolicy, encodeSessionPolicyConfig,
  sendCalls8130, waitForTransactionReceipt8130, allPhasesSucceeded, to8130Account,
  canonicalAuthenticators, sessionPolicyAbi, policyManagerAbi,
} from "viem/experimental/eip8130";
import { client, vibenet, USDV } from "../lib/chain.ts";
import { accountConfig, createSmartAccount, deployment, sequence } from "../lib/aa.ts";
import { drip } from "../lib/faucet.ts";

const manager = deployment.policies.manager;
const sessionPolicy = deployment.policies.sessionPolicy;
const TRANSFER = "0xa9059cbb" as Hex;
const ALLOWED = "0x000000000000000000000000000000000000bEEF";
const STRANGER = "0x000000000000000000000000000000000000dEaD";
const LIMIT = 100_000_000n;                 // 100 USDV (6 dp)
const PERIOD = 604_800n;                    // 1 week
const VALID_UNTIL = BigInt(Math.floor(Date.now() / 1000) + 7 * 86_400);
const erc20 = parseAbi(["function transfer(address,uint256) returns (bool)", "function approve(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"]);
const usdv = (v: bigint) => `${formatUnits(v, 6)} USDV`;
const transferTo = (to: string, amt: bigint) => encodeFunctionData({ abi: erc20, functionName: "transfer", args: [to as `0x${string}`, amt] });

// ── setup ────────────────────────────────────────────────────────────────────
const owner = privateKeyToAccount(generatePrivateKey());
const { account } = await createSmartAccount(owner, { min: parseEther("0.08") });
console.log("account    :", account.address);
await drip(account.address, "usdv");
for (let i = 0; i < 10; i++) {
  const b = await client.readContract({ address: USDV, abi: erc20, functionName: "balanceOf", args: [account.address] });
  if (b > 0n) { console.log("USDV funded:", usdv(b)); break; }
  await new Promise((r) => setTimeout(r, 1500));
}

const policyConfig = encodeSessionPolicyConfig({
  tokenLimits: [{ token: USDV, limit: LIMIT, period: PERIOD }],
  callScopes: [{ target: USDV, selectorRules: [{ selector: TRANSFER, recipients: [ALLOWED] }] }],
});
const session = defineSessionPolicy({ account: account.address, policy: sessionPolicy, manager, policyConfig, validUntil: VALID_UNTIL });
const sessionSigner = privateKeyToAccount(generatePrivateKey());
const { local } = await sequence(account.address);
const change = await account.change(
  [
    authorizeActor(key.trustedExecutor(manager), { scope: actorScope.sender }),
    // POLICY|SELF_PAYER is the minimum that can send a self-paid tx (A6.1 inc 2:
    // POLICY|NONCE alone -> "actor scope insufficient"; adding SENDER -> silently
    // dropped). NONCE buys ordered nonces instead of nonce-free/expiring.
    authorizeActor(key.k1(sessionSigner.address), { scope: actorScope.policy | actorScope.nonce | actorScope.selfPayer, expiry: VALID_UNTIL, policy: session.actorPolicy }),
  ],
  { chainId: vibenet.id, sequence: Number(local) },
);
const authHash = await sendCalls8130(client, { account, accountChanges: [change], calls: [], nonceKey: 0n, gas: 600_000n });
const authReceipt = await waitForTransactionReceipt8130(client, { hash: authHash });
console.log("authorize  : status", authReceipt.status, "gasUsed", authReceipt.gasUsed, `(policy rules = ${size(policyConfig)} B, stored = 52 B)`);
await new Promise((r) => setTimeout(r, 3000));

const sessionAccount = to8130Account({ signer: sessionSigner, address: account.address, authenticator: canonicalAuthenticators.k1, accountConfigAddress: accountConfig });
const spend = async () => client.readContract({
  address: sessionPolicy, abi: sessionPolicyAbi, functionName: "getCurrentSpend",
  args: [session.commitment, { token: USDV, limit: LIMIT, period: Number(PERIOD) }],
});
const balances = async () => ({
  acct: await client.readContract({ address: USDV, abi: erc20, functionName: "balanceOf", args: [account.address] }),
  allowed: await client.readContract({ address: USDV, abi: erc20, functionName: "balanceOf", args: [ALLOWED] }),
});

// Try a session-key action; report accepted/rejected and whether it actually moved
// value. Balance reads lag the receipt ~1 block, so settle before measuring —
// otherwise a successful transfer looks like a silent skip.
async function trySession(label: string, call: { to: `0x${string}`; value: bigint; data: Hex }, gas = 600_000n) {
  const before = await balances();
  try {
    const hash = await sendCalls8130(client, { account: sessionAccount, calls: [call], nonceKey: 0n, gas });
    const r = await waitForTransactionReceipt8130(client, { hash });
    let after = await balances();
    for (let i = 0; i < 6 && after.acct === before.acct; i++) {
      await new Promise((res) => setTimeout(res, 1500));
      after = await balances();
    }
    const moved = before.acct - after.acct;
    // PolicyExecuted = enforced and ran; ExecutionSkipped = silently declined.
    const events = parseEventLogs({ abi: policyManagerAbi, logs: r.logs }).map((l) => l.eventName);
    console.log(`  ${label}\n     MINED status=${r.status} allPhases=${allPhasesSucceeded(r)} gasUsed=${r.gasUsed} moved=${usdv(moved)} managerEvents=[${events.join(",") || "none"}]`);
    return { mined: true, gasUsed: r.gasUsed, moved };
  } catch (e: any) {
    console.log(`  ${label}\n     REJECTED AT SEND: ${(e.details ?? e.shortMessage ?? e.message).split("\n")[0]}`);
    return { mined: false, gasUsed: 0n, moved: 0n };
  }
}

// ── 1. happy path ────────────────────────────────────────────────────────────
console.log("\n=== 1. session key spends 10 USDV to the allowlisted recipient ===");
console.log("   calldata:", size(session.executeCall({ target: USDV, value: 0n, data: transferTo(ALLOWED, 10_000_000n) }).data), "bytes");
const ok = await trySession("transfer 10 USDV -> ALLOWED", session.executeCall({ target: USDV, value: 0n, data: transferTo(ALLOWED, 10_000_000n) }));
console.log("   spend after:", JSON.stringify(await spend(), (k, v) => (typeof v === "bigint" ? String(v) : v)));

// ── 2. gas comparison: same transfer, admin key, no policy ───────────────────
console.log("\n=== 2. SAME transfer sent directly by the admin (no policy) ===");
const directCall = { to: USDV, value: 0n, data: transferTo(ALLOWED, 10_000_000n) };
console.log("   calldata:", size(directCall.data), "bytes");
const dHash = await sendCalls8130(client, { account, calls: [directCall], nonceKey: 0n, gas: 400_000n });
const dReceipt = await waitForTransactionReceipt8130(client, { hash: dHash });
console.log("     MINED status=" + dReceipt.status, "gasUsed=" + dReceipt.gasUsed);
if (ok.mined) {
  const delta = ok.gasUsed - dReceipt.gasUsed;
  console.log(`\n   >>> POLICY GAS OVERHEAD: ${delta} gas (${ok.gasUsed} via session key vs ${dReceipt.gasUsed} direct)`);
}

// ── 3. enforcement: what the policy refuses ──────────────────────────────────
console.log("\n=== 3. attacks ===");
await trySession("(a) BYPASS: session key calls USDV directly, not via manager", { to: USDV, value: 0n, data: transferTo(ALLOWED, 1_000_000n) });
await trySession("(b) WRONG RECIPIENT: transfer 1 USDV -> STRANGER", session.executeCall({ target: USDV, value: 0n, data: transferTo(STRANGER, 1_000_000n) }));
await trySession("(c) WRONG SELECTOR: approve(STRANGER, 1 USDV)", session.executeCall({ target: USDV, value: 0n, data: encodeFunctionData({ abi: erc20, functionName: "approve", args: [STRANGER, 1_000_000n] }) }));

// ── 4. the griefing test: exceed the weekly limit ────────────────────────────
console.log("\n=== 4. GRIEFING: exceed the 100 USDV/week limit (10 already spent) ===");
await trySession("(d) transfer 95 USDV -> ALLOWED (would total 105 > 100)", session.executeCall({ target: USDV, value: 0n, data: transferTo(ALLOWED, 95_000_000n) }));
console.log("   spend after:", JSON.stringify(await spend(), (k, v) => (typeof v === "bigint" ? String(v) : v)));
const fin = await balances();
console.log("   final balances: account", usdv(fin.acct), "| ALLOWED", usdv(fin.allowed), "| (100 USDV cap enforced?)");
