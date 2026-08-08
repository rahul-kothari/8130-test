// A6.1 — show every wire structure in a session-key setup, raw and decoded:
// the rules blob, the actor identities, the actor CHANGES that get signed, the
// signed change payload, what the account ends up storing, and the calldata a
// session key sends on every transaction.
import {
  parseEther, parseAbi, encodeFunctionData, decodeAbiParameters, decodeFunctionData,
  size, formatUnits, type Hex,
} from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import {
  actorScope, authorizeActor, key, defineSessionPolicy, encodeSessionPolicyConfig,
  sendCalls8130, waitForTransactionReceipt8130, getActorConfig8130, getPolicy8130,
  policyManagerAbi,
} from "viem/experimental/eip8130";
import { client, vibenet, USDV } from "../lib/chain.ts";
import { accountConfig, createSmartAccount, deployment, sequence } from "../lib/aa.ts";

const manager = deployment.policies.manager;
const sessionPolicy = deployment.policies.sessionPolicy;
const TRANSFER = "0xa9059cbb" as Hex;
const ALLOWED = "0x000000000000000000000000000000000000bEEF";
const VALID_UNTIL = BigInt(Math.floor(Date.now() / 1000) + 7 * 86_400);
const erc20 = parseAbi(["function transfer(address,uint256) returns (bool)"]);
const j = (v: unknown) => JSON.stringify(v, (k, x) => (typeof x === "bigint" ? String(x) : x), 2);
const chunk = (h: Hex) => (h.slice(2).match(/.{1,64}/g) ?? []).map((w, i) => `  [${String(i).padStart(2)}] ${w}`).join("\n");

// ── 1. the rules ─────────────────────────────────────────────────────────────
const policyConfig = encodeSessionPolicyConfig({
  tokenLimits: [{ token: USDV, limit: 100_000_000n, period: 604_800n }],
  callScopes: [{ target: USDV, selectorRules: [{ selector: TRANSFER, recipients: [ALLOWED] }] }],
});
console.log("=== 1. THE RULES (policyConfig) — abi.encode(SessionPolicy.Config) ===");
console.log("size:", size(policyConfig), "bytes\n");
console.log("raw hex, one 32-byte word per line:");
console.log(chunk(policyConfig));

const configAbi = [{
  type: "tuple",
  components: [
    { name: "tokenLimits", type: "tuple[]", components: [{ name: "token", type: "address" }, { name: "limit", type: "uint256" }, { name: "period", type: "uint40" }] },
    { name: "callScopes", type: "tuple[]", components: [{ name: "target", type: "address" }, { name: "selectorRules", type: "tuple[]", components: [{ name: "selector", type: "bytes4" }, { name: "recipients", type: "address[]" }] }] },
  ],
}] as const;
console.log("\ndecoded back:");
console.log(j(decodeAbiParameters(configAbi, policyConfig)[0]));

// ── 2. actors and the commitment ─────────────────────────────────────────────
const owner = privateKeyToAccount(generatePrivateKey());
const sessionSigner = privateKeyToAccount(generatePrivateKey());
const { account } = await createSmartAccount(owner, { min: parseEther("0.05") });
const session = defineSessionPolicy({ account: account.address, policy: sessionPolicy, manager, policyConfig, validUntil: VALID_UNTIL });

console.log("\n\n=== 2. ACTOR IDENTITIES (key.*) — 'who', not 'what they may do' ===");
console.log("session key  key.k1(" + sessionSigner.address + "):");
console.log(j(key.k1(sessionSigner.address)));
console.log("\nmanager      key.trustedExecutor(" + manager + "):");
console.log(j(key.trustedExecutor(manager)));
console.log("\ncommitment (binds account+policy+rules+window+salt):", session.commitment);
console.log("actorPolicy passed to authorizeActor:");
console.log(j(session.actorPolicy));

// ── 3. the actor CHANGES that get signed ─────────────────────────────────────
const mgrChange = authorizeActor(key.trustedExecutor(manager), { scope: actorScope.sender });
const keyChange = authorizeActor(key.k1(sessionSigner.address), {
  scope: actorScope.policy | actorScope.nonce | actorScope.selfPayer,
  expiry: VALID_UNTIL,
  policy: session.actorPolicy,
});
console.log("\n\n=== 3. ACTOR CHANGES (unsigned) ===");
console.log("manager change    :", j(mgrChange));
console.log("session key change:", j(keyChange));
console.log("\npolicyData in that change =", size(keyChange.policyData!), "bytes:");
console.log("   manager   :", keyChange.policyData!.slice(0, 42));
console.log("   commitment: 0x" + keyChange.policyData!.slice(42));

const { local } = await sequence(account.address);
const signed = await account.change([mgrChange, keyChange], { chainId: vibenet.id, sequence: Number(local) });
console.log("\nSIGNED change payload (what rides in the tx):");
console.log(j(signed));

// ── 4. apply, then read back what the ACCOUNT stores ─────────────────────────
const hash = await sendCalls8130(client, { account, accountChanges: [signed], calls: [], nonceKey: 0n, gas: 600_000n });
const receipt = await waitForTransactionReceipt8130(client, { hash });
console.log("\napplied: status", receipt.status, "gasUsed", receipt.gasUsed);
await new Promise((r) => setTimeout(r, 3000));

const actorId = key.k1(sessionSigner.address).actorId;
const cfg = await getActorConfig8130(client, { account: account.address, actorId, accountConfiguration: accountConfig });
const pol = await getPolicy8130(client, { account: account.address, actorId, accountConfiguration: accountConfig });
console.log("\n\n=== 4. WHAT THE ACCOUNT STORES (read back on-chain) ===");
console.log("getActorConfig:", j(cfg));
console.log("  scope 0x" + cfg.scope.toString(16).padStart(2, "0"), "= 0b" + cfg.scope.toString(2).padStart(8, "0"),
  `-> sender=${!!(cfg.scope & 1)} policy=${!!(cfg.scope & 2)} nonce=${!!(cfg.scope & 4)} selfPayer=${!!(cfg.scope & 8)}`);
console.log("getPolicy     :", j(pol));
console.log(`\nStored: 20 B manager + 32 B commitment = 52 B. The ${size(policyConfig)} B rule set is NOT on chain.`);

// ── 5. the calldata sent on EVERY session-key tx ─────────────────────────────
const action = encodeFunctionData({ abi: erc20, functionName: "transfer", args: [ALLOWED, 10_000_000n] });
const call = session.executeCall({ target: USDV, value: 0n, data: action });
console.log("\n\n=== 5. CALLDATA THE SESSION KEY SENDS EVERY TIME ===");
console.log("to  :", call.to, "(the manager)");
console.log("size:", size(call.data), "bytes  vs", size(action), "bytes for the direct transfer");
const dec = decodeFunctionData({ abi: policyManagerAbi, data: call.data });
console.log("decoded:", j(dec));

const zeros = (h: Hex) => (h.slice(2).match(/.{2}/g) ?? []).filter((b) => b === "00").length;
for (const [label, d] of [["direct transfer", action], ["session-key execute", call.data]] as const) {
  const z = zeros(d), nz = size(d) - z;
  console.log(`\n${label}: ${size(d)} B = ${z} zero + ${nz} nonzero -> calldata gas ${z * 4 + nz * 16}`);
}
