// A6.1 Inc 2 — what scope does a session key ACTUALLY need?
//
// The docs disagree: our skill file says `actorScope.policy | actorScope.nonce`
// and "NOT sender"; viem's `defineSessionPolicy` example says `actorScope.sender`;
// viem's `authorizeActor` docstring says POLICY-only, "do NOT add SCOPE_SENDER",
// and mentions selfPayer in passing. First run of A6.2 showed POLICY|NONCE is
// REJECTED with "actor scope insufficient", so none of the docs are right for a
// self-paid send.
//
// Method: ONE account, ONE config change authorizing four session keys with
// different scopes — all sharing the SAME policy commitment (which also sets up
// the "do two actors share one budget?" test). Then have each attempt the same
// allowed transfer and see which scopes can send.
import { parseEther, parseAbi, encodeFunctionData, formatUnits, type Hex } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import {
  actorScope, authorizeActor, key, defineSessionPolicy, encodeSessionPolicyConfig,
  sendCalls8130, waitForTransactionReceipt8130, to8130Account, canonicalAuthenticators,
  sessionPolicyAbi,
} from "viem/experimental/eip8130";
import { client, vibenet, USDV } from "../lib/chain.ts";
import { accountConfig, createSmartAccount, deployment, sequence } from "../lib/aa.ts";
import { drip } from "../lib/faucet.ts";

const manager = deployment.policies.manager;
const sessionPolicy = deployment.policies.sessionPolicy;
const TRANSFER = "0xa9059cbb" as Hex;
const ALLOWED = "0x000000000000000000000000000000000000bEEF";
const LIMIT = 100_000_000n, PERIOD = 604_800n;
const VALID_UNTIL = BigInt(Math.floor(Date.now() / 1000) + 7 * 86_400);
const erc20 = parseAbi(["function transfer(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"]);
const usdv = (v: bigint) => `${formatUnits(v, 6)} USDV`;

const S = actorScope;
const probes = [
  { name: "policy|nonce                (skill file's advice)", scope: S.policy | S.nonce, ordered: true },
  { name: "policy|nonce|selfPayer      (hypothesis)", scope: S.policy | S.nonce | S.selfPayer, ordered: true },
  { name: "policy|selfPayer            (no NONCE -> nonce-free)", scope: S.policy | S.selfPayer, ordered: false },
  { name: "policy|sender|nonce|selfPayer (kitchen sink)", scope: S.policy | S.sender | S.nonce | S.selfPayer, ordered: true },
];

const owner = privateKeyToAccount(generatePrivateKey());
const { account } = await createSmartAccount(owner, { min: parseEther("0.1") });
console.log("account:", account.address);
await drip(account.address, "usdv");
for (let i = 0; i < 10; i++) {
  const b = await client.readContract({ address: USDV, abi: erc20, functionName: "balanceOf", args: [account.address] });
  if (b > 0n) { console.log("USDV   :", usdv(b)); break; }
  await new Promise((r) => setTimeout(r, 1500));
}

// One policy, shared by every probe key.
const policyConfig = encodeSessionPolicyConfig({
  tokenLimits: [{ token: USDV, limit: LIMIT, period: PERIOD }],
  callScopes: [{ target: USDV, selectorRules: [{ selector: TRANSFER, recipients: [ALLOWED] }] }],
});
const session = defineSessionPolicy({ account: account.address, policy: sessionPolicy, manager, policyConfig, validUntil: VALID_UNTIL });
console.log("shared commitment:", session.commitment);

const signers = probes.map(() => privateKeyToAccount(generatePrivateKey()));
const { local } = await sequence(account.address);
const change = await account.change(
  [
    authorizeActor(key.trustedExecutor(manager), { scope: S.sender }),
    ...probes.map((p, i) => authorizeActor(key.k1(signers[i].address), { scope: p.scope, expiry: VALID_UNTIL, policy: session.actorPolicy })),
  ],
  { chainId: vibenet.id, sequence: Number(local) },
);
const hash = await sendCalls8130(client, { account, accountChanges: [change], calls: [], nonceKey: 0n, gas: 900_000n });
const r = await waitForTransactionReceipt8130(client, { hash });
console.log("authorize 4 session keys + manager: status", r.status, "gasUsed", r.gasUsed);
await new Promise((res) => setTimeout(res, 3000));

const spend = async () => client.readContract({
  address: sessionPolicy, abi: sessionPolicyAbi, functionName: "getCurrentSpend",
  args: [session.commitment, { token: USDV, limit: LIMIT, period: Number(PERIOD) }],
});
const bal = async () => client.readContract({ address: USDV, abi: erc20, functionName: "balanceOf", args: [ALLOWED] });

console.log("\n=== each key attempts the SAME allowed transfer (1 USDV -> ALLOWED) ===");
for (const [i, p] of probes.entries()) {
  const acct = to8130Account({ signer: signers[i], address: account.address, authenticator: canonicalAuthenticators.k1, accountConfigAddress: accountConfig });
  const call = session.executeCall({ target: USDV, value: 0n, data: encodeFunctionData({ abi: erc20, functionName: "transfer", args: [ALLOWED, 1_000_000n] }) });
  const before = await bal();
  try {
    const h = await sendCalls8130(client, { account: acct, calls: [call], ...(p.ordered ? { nonceKey: 0n } : {}), gas: 700_000n });
    const rr = await waitForTransactionReceipt8130(client, { hash: h });
    const moved = (await bal()) - before;
    console.log(`  scope 0x${p.scope.toString(16).padStart(2, "0")} ${p.name}\n     MINED status=${rr.status} gasUsed=${rr.gasUsed} moved=${usdv(moved)}`);
  } catch (e: any) {
    console.log(`  scope 0x${p.scope.toString(16).padStart(2, "0")} ${p.name}\n     REJECTED: ${(e.details ?? e.shortMessage ?? e.message).split("\n")[0]}`);
  }
}

console.log("\nshared-commitment budget after the run:", JSON.stringify(await spend(), (k, v) => (typeof v === "bigint" ? String(v) : v)));
console.log("(if >1 key succeeded, they drew from ONE budget keyed by the shared commitment)");
