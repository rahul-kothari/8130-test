// A6.1 — can a policy-gated key call its target DIRECTLY, skipping the manager?
//
// A single dropped tx proves nothing on Vibenet (silent drops happen), so try the
// bypass three times and a legitimate manager-routed call as a control. If every
// bypass is dropped and every control mines, the protocol gate is real — but the
// way it refuses (no receipt, no error) is itself worth reporting.
import { parseEther, parseAbi, encodeFunctionData, formatUnits } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import {
  actorScope, authorizeActor, key, defineSessionPolicy, encodeSessionPolicyConfig,
  sendCalls8130, waitForTransactionReceipt8130, to8130Account, canonicalAuthenticators,
} from "viem/experimental/eip8130";
import { client, vibenet, USDV } from "../lib/chain.ts";
import { accountConfig, createSmartAccount, deployment, sequence } from "../lib/aa.ts";
import { drip } from "../lib/faucet.ts";

const manager = deployment.policies.manager;
const sessionPolicy = deployment.policies.sessionPolicy;
const ALLOWED = "0x000000000000000000000000000000000000bEEF";
const VALID_UNTIL = BigInt(Math.floor(Date.now() / 1000) + 7 * 86_400);
const erc20 = parseAbi(["function transfer(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"]);

const owner = privateKeyToAccount(generatePrivateKey());
const { account } = await createSmartAccount(owner, { min: parseEther("0.12") });
console.log("account:", account.address);
await drip(account.address, "usdv");
for (let i = 0; i < 10; i++) {
  const b = await client.readContract({ address: USDV, abi: erc20, functionName: "balanceOf", args: [account.address] });
  if (b > 0n) { console.log("USDV   :", formatUnits(b, 6), "\n"); break; }
  await new Promise((r) => setTimeout(r, 1500));
}

const policyConfig = encodeSessionPolicyConfig({
  tokenLimits: [{ token: USDV, limit: 100_000_000n, period: 604_800n }],
  callScopes: [{ target: USDV, selectorRules: [{ selector: "0xa9059cbb", recipients: [ALLOWED] }] }],
});
const session = defineSessionPolicy({ account: account.address, policy: sessionPolicy, manager, policyConfig, validUntil: VALID_UNTIL });
const sk = privateKeyToAccount(generatePrivateKey());
const { local } = await sequence(account.address);
const change = await account.change(
  [
    authorizeActor(key.trustedExecutor(manager), { scope: actorScope.sender }),
    authorizeActor(key.k1(sk.address), { scope: actorScope.policy | actorScope.nonce | actorScope.selfPayer, expiry: VALID_UNTIL, policy: session.actorPolicy }),
  ],
  { chainId: vibenet.id, sequence: Number(local) },
);
const ar = await waitForTransactionReceipt8130(client, { hash: await sendCalls8130(client, { account, accountChanges: [change], calls: [], nonceKey: 0n, gas: 700_000n }) });
console.log("authorize: status", ar.status, "\n");
await new Promise((r) => setTimeout(r, 3000));

const acct = to8130Account({ signer: sk, address: account.address, authenticator: canonicalAuthenticators.k1, accountConfigAddress: accountConfig });
const direct = { to: USDV, value: 0n, data: encodeFunctionData({ abi: erc20, functionName: "transfer", args: [ALLOWED, 1_000_000n] }) };
const routed = session.executeCall({ target: USDV, value: 0n, data: encodeFunctionData({ abi: erc20, functionName: "transfer", args: [ALLOWED, 1_000_000n] }) });

async function attempt(label: string, call: any) {
  let hash: string | undefined;
  try {
    hash = await sendCalls8130(client, { account: acct, calls: [call], nonceKey: 0n, gas: 900_000n });
    const r = await waitForTransactionReceipt8130(client, { hash: hash as `0x${string}` });
    console.log(`  ${label}: MINED status=${r.status} gasUsed=${r.gasUsed}`);
  } catch {
    // give it longer than the 60s helper, then decide
    await new Promise((res) => setTimeout(res, 15000));
    const r = hash ? await client.getTransactionReceipt({ hash: hash as `0x${string}` }).catch(() => null) : null;
    console.log(`  ${label}: ${r ? `MINED LATE status=${r.status}` : `NO RECEIPT — DROPPED (accepted hash ${hash?.slice(0, 12)}…)`}`);
  }
  await new Promise((res) => setTimeout(res, 2000));
}

console.log("=== bypass attempts: session key -> USDV directly (skipping manager) ===");
for (let i = 1; i <= 3; i++) await attempt(`bypass #${i}`, direct);
console.log("\n=== control: same key, same transfer, routed via the manager ===");
await attempt("routed  ", routed);
