/**
 * Sponsored session keys, and who eats the gas when the policy says no.
 *
 * A session key holds no ETH and is NEVER the tx sender - the ACCOUNT is. The key
 * only signs. Gas comes from the `payer` field, so:
 *   SELF_PAYER = "this actor may spend the ACCOUNT's eth on gas"  (not "the key has funds")
 *   no SELF_PAYER = the key can still act, but ONLY if someone sponsors it
 *
 * FINDINGS - the three ways an 8130 tx can fail, and what each costs:
 *
 * 1. DROPPED AT VALIDATION - free, no receipt, sendCalls throws
 *    e.g. policy|nonce (0x06) trying to self-pay -> "actor scope insufficient".
 *    The node checks the actor's SCOPE before admitting the tx. Nothing is mined,
 *    nobody pays. This is the good failure mode.
 *
 * 2. MINED AND REVERTED (status 0x0) - GAS IS SPENT, state rolled back
 *    e.g. recipient not on the allowlist, wrong selector, over the weekly limit,
 *    or calling the token directly to skip the manager. The POLICY is only checked
 *    during execution, so the tx is already in a block by the time it fails.
 *    -> whoever is the payer loses real eth for a tx that could never succeed.
 *
 * 3. SILENTLY DROPPED - free, but invisible (a Vibenet bug, not semantics)
 *    hash returned by the RPC, then never mined, no receipt, no error. Imitates
 *    (1) and fooled me twice into inventing rules that don't exist.
 *
 * The asymmetry between 1 and 2 IS the griefing vector: scope violations are
 * rejected for free, policy violations are rejected for money. The policy preimage
 * is in the calldata and the gating views are `pure`, so a node COULD check it at
 * validation - it just doesn't.
 *
 * Tests below:
 *   1. policy|nonce (NO selfPayer), SPONSORED   -> works, account eth delta 0
 *   2. same key, self-paid                      -> dropped at validation (case 1)
 *   3. policy|nonce|selfPayer, self-paid        -> works, ACCOUNT pays
 *   4. SPONSORED tx the policy rejects          -> mined 0x0, PAYER pays (case 2)
 */
import { parseEther, parseAbi, encodeFunctionData, formatEther, formatUnits } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import {
  actorScope, authorizeActor, key, defineSessionPolicy, encodeSessionPolicyConfig,
  sendCalls8130, waitForTransactionReceipt8130, to8130Account, canonicalAuthenticators,
  getTransaction8130,
} from "viem/experimental/eip8130";
import { createPayerClient, sendSponsoredCalls } from "viem/experimental/eip8168";
import { client, vibenet, USDV, PAYER_URL } from "../lib/chain.ts";
import { accountConfig, createSmartAccount, deployment, sequence } from "../lib/aa.ts";
import { drip } from "../lib/faucet.ts";

const manager = deployment.policies.manager;
const sessionPolicy = deployment.policies.sessionPolicy;
const ALLOWED = "0x000000000000000000000000000000000000bEEF";
const STRANGER = "0x000000000000000000000000000000000000dEaD";
const VALID_UNTIL = BigInt(Math.floor(Date.now() / 1000) + 7 * 86_400);
const erc20 = parseAbi(["function transfer(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"]);
const xfer = (to: string, amt: bigint) => encodeFunctionData({ abi: erc20, functionName: "transfer", args: [to as `0x${string}`, amt] });
const payerClient = createPayerClient({ url: PAYER_URL });

/** Balance reads lag the receipt ~1 block, and can even go BACKWARDS on this RPC.
 *  Poll until stable before measuring, or a real payment reads as zero. */
async function settled(a: `0x${string}`) {
  let prev = await client.getBalance({ address: a });
  for (let i = 0; i < 8; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    const now = await client.getBalance({ address: a });
    if (now === prev) return now;
    prev = now;
  }
  return prev;
}

// ── setup: one account, two session keys differing only in SELF_PAYER ────────
const owner = privateKeyToAccount(generatePrivateKey());
const { account } = await createSmartAccount(owner, { min: parseEther("0.08") });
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

const noPay = privateKeyToAccount(generatePrivateKey());   // policy|nonce            -> sponsored only
const selfPay = privateKeyToAccount(generatePrivateKey()); // policy|nonce|selfPayer  -> can self-pay
const { local } = await sequence(account.address);
const change = await account.change(
  [
    authorizeActor(key.trustedExecutor(manager), { scope: actorScope.sender }),
    authorizeActor(key.k1(noPay.address), { scope: actorScope.policy | actorScope.nonce, expiry: VALID_UNTIL, policy: session.actorPolicy }),
    authorizeActor(key.k1(selfPay.address), { scope: actorScope.policy | actorScope.nonce | actorScope.selfPayer, expiry: VALID_UNTIL, policy: session.actorPolicy }),
  ],
  { chainId: vibenet.id, sequence: Number(local) },
);
const ar = await waitForTransactionReceipt8130(client, { hash: await sendCalls8130(client, { account, accountChanges: [change], calls: [], nonceKey: 0n, gas: 900_000n }) });
console.log("authorize (manager + 2 session keys): status", ar.status, "\n");
await new Promise((r) => setTimeout(r, 3000));

const noPayAcct = to8130Account({ signer: noPay, address: account.address, authenticator: canonicalAuthenticators.k1, accountConfigAddress: accountConfig });
const selfPayAcct = to8130Account({ signer: selfPay, address: account.address, authenticator: canonicalAuthenticators.k1, accountConfigAddress: accountConfig });

// ── 1. no SELF_PAYER, sponsored -> works, and the account pays nothing ───────
console.log("=== 1. policy|nonce (NO selfPayer), SPONSORED by the hosted payer ===");
const good = await sendSponsoredCalls(client, {
  account: noPayAcct, payerClient,
  calls: [session.executeCall({ target: USDV, value: 0n, data: xfer(ALLOWED, 1_000_000n) })],
  gas: 2_000_000n, context: { flow: "transact" },
});
const goodReceipt = await waitForTransactionReceipt8130(client, { hash: good.transactionHash });
const goodTx: any = await getTransaction8130(client, { hash: good.transactionHash });
const PAYER = (goodTx?.payer ?? "0x") as `0x${string}`;
console.log("   MINED status=" + goodReceipt.status, "gasUsed=" + goodReceipt.gasUsed);
console.log("   payer :", PAYER, "| sender:", account.address, "<- the ACCOUNT is the sender, not the key");

// ── 2. same key, self-paid -> dropped at validation, costs nothing ───────────
console.log("\n=== 2. same key, SELF-PAID (no payer) -> expect validation drop, no gas ===");
try {
  const h = await sendCalls8130(client, { account: noPayAcct, calls: [session.executeCall({ target: USDV, value: 0n, data: xfer(ALLOWED, 1_000_000n) })], nonceKey: 0n, gas: 900_000n });
  console.log("   MINED status=" + (await waitForTransactionReceipt8130(client, { hash: h })).status, "(unexpected)");
} catch (e: any) {
  console.log("   THREW AT SEND:", (e.details ?? e.shortMessage ?? e.message).split("\n")[0]);
  console.log("   -> no hash, no receipt, NO GAS. Case 1 failure mode.");
}

// ── 3. with SELF_PAYER, self-paid -> the ACCOUNT pays ────────────────────────
console.log("\n=== 3. policy|nonce|selfPayer, SELF-PAID -> expect the ACCOUNT to pay ===");
{
  const before = await settled(account.address);
  const h = await sendCalls8130(client, { account: selfPayAcct, calls: [session.executeCall({ target: USDV, value: 0n, data: xfer(ALLOWED, 1_000_000n) })], nonceKey: 0n, gas: 900_000n });
  const r = await waitForTransactionReceipt8130(client, { hash: h });
  const after = await settled(account.address);
  console.log("   MINED status=" + r.status, "gasUsed=" + r.gasUsed, "| ACCOUNT paid", formatEther(before - after), "ETH");
}

// ── 4. the griefing case: sponsored tx the policy rejects -> PAYER pays ──────
console.log("\n=== 4. GRIEFING: SPONSORED tx the policy rejects (recipient not allowlisted) ===");
{
  const pBefore = await settled(PAYER);
  const aBefore = await settled(account.address);
  console.log("   before -> payer:", formatEther(pBefore), "| account:", formatEther(aBefore));
  const bad = await sendSponsoredCalls(client, {
    account: noPayAcct, payerClient,
    calls: [session.executeCall({ target: USDV, value: 0n, data: xfer(STRANGER, 1_000_000n) })],
    gas: 2_000_000n, context: { flow: "transact" },
  });
  const r = await waitForTransactionReceipt8130(client, { hash: bad.transactionHash });
  const pAfter = await settled(PAYER);
  const aAfter = await settled(account.address);
  console.log("   MINED status=" + r.status, "gasUsed=" + r.gasUsed, "<- case 2: mined AND reverted, so gas IS spent");
  console.log("   after  -> payer:", formatEther(pAfter), "| account:", formatEther(aAfter));
  console.log("\n   PAYER   paid:", formatEther(pBefore - pAfter), "ETH");
  console.log("   ACCOUNT paid:", formatEther(aBefore - aAfter), "ETH");
  console.log(pBefore - pAfter > 0n
    ? "   >>> The PAYER funded a tx the policy was always going to reject."
    : "   >>> The payer did not pay.");
}
