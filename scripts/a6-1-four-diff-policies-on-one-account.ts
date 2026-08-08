/**
 * One smart account - N session keys each with different scopes. All share the same policy (same salt):
 * policy = spend 100 USDV per week and can only call USDV.transfer(allowlist of recipients).
 * Policy also has a salt so two keys can have identical rules without butting into each other's budget.
 * Here we purposely use the SAME salt to test the shared budget.
 * (SessionPolicy is a normal deployed contract, NOT a precompile - it tracks the usage)
 *
 * Scopes is a bitmask with these values:
 * sender        0x01 = 0b00000001 (bit 0)
 * policy        0x02 = 0b00000010 (bit 1)
 * nonce         0x04 = 0b00000100 (bit 2)
 * selfPayer     0x08 = 0b00001000 (bit 3)
 * sponsorPayer  0x10 = 0b00010000 (bit 4)
 *
 * The scopes we try (all SELF-PAID here, so SELF_PAYER is the deciding bit):
 * policy|nonce                  0b00000110 (0x06=6)  -> FAILS - key holds no eth and may not spend the ACCOUNT's eth on gas
 * policy|sender                 0b00000011 (0x03=3)  -> FAILS - same reason; SENDER doesn't help
 * policy|selfPayer              0b00001010 (0x0a=10) -> works - no nonce bit, so nonce-free (expiring) mode
 * policy|sender|selfPayer       0b00001011 (0x0b=11) -> works
 * policy|nonce|selfPayer        0b00001110 (0x0e=14) -> works - ordered (sequenced) nonces
 * policy|sender|nonce|selfPayer 0b00001111 (0x0f=15) -> works - everything on
 *
 * Conclusion: SELF_PAYER alone decides accept vs reject for a self-paid tx.
 * SENDER changes nothing (viem says don't add it; it is merely redundant).
 * NONCE only picks ordered vs nonce-free. A key WITHOUT selfPayer isn't broken -
 * it is sponsored-only (see a6-2-sponsored.ts).
 *
 * Method: ONE account, ONE config change authorizing every key - all sharing the
 * SAME policy commitment (which also sets up the "do two actors share one
 * budget?" test). Then each key attempts the same allowed transfer.
 */
import { parseEther, parseAbi, encodeFunctionData, formatUnits, type Hex } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import {
  actorScope, authorizeActor, key, defineSessionPolicy, encodeSessionPolicyConfig,
  sendCalls8130, waitForTransactionReceipt8130, to8130Account, canonicalAuthenticators,
  sessionPolicyAbi, getActorConfig8130,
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
// NOTE: 6 keys + the manager = 7 actor changes in one config change is REJECTED
// with "transaction type not supported" (at both 1.0M and 1.4M gas), while 5
// changes go through. There is an undocumented cap on actor changes per config
// change — exact boundary not pinned down. Kept to the 4 decisive scopes.
const probes = [
  { name: "policy|nonce                  (what the skill file advises)", scope: S.policy | S.nonce, ordered: true },
  { name: "policy|sender                 (SENDER, still no payer bit)", scope: S.policy | S.sender, ordered: false },
  { name: "policy|nonce|selfPayer        (the working default)", scope: S.policy | S.nonce | S.selfPayer, ordered: true },
  { name: "policy|sender|nonce|selfPayer (everything on)", scope: S.policy | S.sender | S.nonce | S.selfPayer, ordered: true },
];

// create account, get USDV
const owner = privateKeyToAccount(generatePrivateKey());
const { account } = await createSmartAccount(owner, { min: parseEther("0.15") });
console.log("account:", account.address);
await drip(account.address, "usdv");
for (let i = 0; i < 10; i++) {
  const b = await client.readContract({ address: USDV, abi: erc20, functionName: "balanceOf", args: [account.address] });
  if (b > 0n) { console.log("USDV   :", usdv(b)); break; }
  await new Promise((r) => setTimeout(r, 1500));
}

// One policy, shared by every session key. Salt defaults to 0 for all of them.
const policyConfig = encodeSessionPolicyConfig({
  tokenLimits: [{ token: USDV, limit: LIMIT, period: PERIOD }],
  callScopes: [{ target: USDV, selectorRules: [{ selector: TRANSFER, recipients: [ALLOWED] }] }],
});
const session = defineSessionPolicy({ account: account.address, policy: sessionPolicy, manager, policyConfig, validUntil: VALID_UNTIL });
console.log("shared commitment:", session.commitment);

// one key per scope - same policy, different permissions
const signers = probes.map(() => privateKeyToAccount(generatePrivateKey()));
const { local } = await sequence(account.address);
const change = await account.change(
  [
    authorizeActor(key.trustedExecutor(manager), { scope: S.sender }),
    ...probes.map((p, i) => authorizeActor(key.k1(signers[i].address), { scope: p.scope, expiry: VALID_UNTIL, policy: session.actorPolicy })),
  ],
  { chainId: vibenet.id, sequence: Number(local) },
);
const hash = await sendCalls8130(client, { account, accountChanges: [change], calls: [], nonceKey: 0n, gas: 1_000_000n });
const r = await waitForTransactionReceipt8130(client, { hash });
console.log(`authorize ${probes.length} session keys + manager: status`, r.status, "gasUsed", r.gasUsed);
await new Promise((res) => setTimeout(res, 3000));

const spend = async () => client.readContract({
  address: sessionPolicy, abi: sessionPolicyAbi, functionName: "getCurrentSpend",
  args: [session.commitment, { token: USDV, limit: LIMIT, period: Number(PERIOD) }],
});
const bal = async () => client.readContract({ address: USDV, abi: erc20, functionName: "balanceOf", args: [ALLOWED] });

console.log("\n=== each key attempts the SAME allowed transfer (1 USDV -> ALLOWED), SELF-PAID ===");
for (const [i, p] of probes.entries()) {
  const scopeHex = `0x${p.scope.toString(16).padStart(2, "0")}`;
  // confirm the scope really stored - an authorize could silently differ
  const stored = await getActorConfig8130(client, { account: account.address, actorId: key.k1(signers[i].address).actorId, accountConfiguration: accountConfig });
  const acct = to8130Account({ signer: signers[i], address: account.address, authenticator: canonicalAuthenticators.k1, accountConfigAddress: accountConfig });
  // `ordered: true` sends on the sequenced channel (nonceKey 0) - only allowed
  // with the NONCE bit. Omitting nonceKey lets viem pick nonce-free instead.
  const call = session.executeCall({ target: USDV, value: 0n, data: encodeFunctionData({ abi: erc20, functionName: "transfer", args: [ALLOWED, 1_000_000n] }) });
  const before = await bal();
  console.log(`\n  scope ${scopeHex} ${p.name}`);
  console.log(`     stored on-chain: 0x${stored.scope.toString(16).padStart(2, "0")} | nonce mode: ${p.ordered ? "ordered (nonceKey 0)" : "nonce-free"}`);
  try {
    const h = await sendCalls8130(client, { account: acct, calls: [call], ...(p.ordered ? { nonceKey: 0n } : {}), gas: 700_000n });
    const rr = await waitForTransactionReceipt8130(client, { hash: h });
    let after = await bal();
    for (let k = 0; k < 6 && after === before; k++) { await new Promise((res) => setTimeout(res, 1500)); after = await bal(); }
    console.log(`     MINED status=${rr.status} gasUsed=${rr.gasUsed} moved=${usdv(after - before)}`);
  } catch (e: any) {
    console.log(`     REJECTED: ${(e.details ?? e.shortMessage ?? e.message).split("\n")[0]}`);
  }
  await new Promise((res) => setTimeout(res, 1500));
}

console.log("\nshared-commitment budget after the run:", JSON.stringify(await spend(), (k, v) => (typeof v === "bigint" ? String(v) : v)));
console.log("(every key that succeeded drew from ONE budget keyed by the shared commitment)");
