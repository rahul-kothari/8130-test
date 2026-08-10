/**
 * Two questions this answers on-chain:
 *
 * A) WHO PAYS? Every 8130 tx has a `sender` (always the ACCOUNT) and a `payer`.
 *    The signing key is never the sender and never pays — it only signs. So:
 *      - admin sends            -> the ACCOUNT's ETH pays (admin scope 0x00 includes self-pay)
 *      - session key + SELF_PAYER -> the ACCOUNT's ETH pays (same money, different signer)
 *      - session key, no SELF_PAYER -> must be sponsored; a third party pays
 *    Even the `account.change` that installs the session key is paid by the
 *    ACCOUNT, not by the .env funder EOA (that EOA only tops the account up once).
 *
 * B) NONCES. `nonceKey` is a CHANNEL id, not the nonce value. Each channel keeps
 *    its own counter that auto-increments; you never pass the counter yourself.
 *      - actor WITH SCOPE_NONCE   -> may use sequenced channels (nonceKey 0, 1, 2 ...)
 *      - actor WITHOUT SCOPE_NONCE-> confined to nonce-free (nonceKey = 2^256-1),
 *                                    which has no counter and uses a short expiry
 * We send 3 txs each way and print the counters.
 */
import { parseEther, parseAbi, encodeFunctionData, formatEther, formatUnits } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import {
  actorScope, authorizeActor, key, defineSessionPolicy, encodeSessionPolicyConfig,
  sendCalls8130, waitForTransactionReceipt8130, to8130Account, canonicalAuthenticators,
  getTransactionCount8130, nonceKeyMax,
} from "viem/experimental/eip8130";
import { client, vibenet, USDV } from "../lib/chain.ts";
import { accountConfig, createSmartAccount, deployment, sequence } from "../lib/aa.ts";
import { drip } from "../lib/faucet.ts";

const manager = deployment.policies.manager;
const ALLOWED = "0x000000000000000000000000000000000000bEEF";
const VALID_UNTIL = BigInt(Math.floor(Date.now() / 1000) + 7 * 86_400);
const erc20 = parseAbi(["function transfer(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"]);
const xfer = (amt: bigint) => encodeFunctionData({ abi: erc20, functionName: "transfer", args: [ALLOWED, amt] });
const eth = (a: string) => client.getBalance({ address: a as `0x${string}` });
/** balances lag the receipt ~1 block */
async function settled(a: string) {
  let prev = await eth(a);
  for (let i = 0; i < 8; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    const now = await eth(a);
    if (now === prev) return now;
    prev = now;
  }
  return prev;
}

const funderAddr = "0x7988496DA0b4B2e819c1504149442F7A11872915"; // the .env EOA
const owner = privateKeyToAccount(generatePrivateKey());
const { account } = await createSmartAccount(owner, { min: parseEther("0.15") });
console.log("account (the 8130 smart account):", account.address);
console.log("owner  (admin actor, scope 0x00):", owner.address);
await drip(account.address, "usdv");
for (let i = 0; i < 10; i++) {
  const b = await client.readContract({ address: USDV, abi: erc20, functionName: "balanceOf", args: [account.address] });
  if (b > 0n) { console.log("USDV:", formatUnits(b, 6), "\n"); break; }
  await new Promise((r) => setTimeout(r, 1500));
}

// ── A) who pays for the account.change that installs the session keys? ───────
const policyConfig = encodeSessionPolicyConfig({
  tokenLimits: [{ token: USDV, limit: 100_000_000n, period: 604_800n }],
  callScopes: [{ target: USDV, selectorRules: [{ selector: "0xa9059cbb", recipients: [ALLOWED] }] }],
});
const session = defineSessionPolicy({ account: account.address, policy: deployment.policies.sessionPolicy, manager, policyConfig, validUntil: VALID_UNTIL });
const withNonce = privateKeyToAccount(generatePrivateKey());  // policy|nonce|selfPayer
const noNonce = privateKeyToAccount(generatePrivateKey());    // policy|selfPayer  (no NONCE)

const acctEthBefore = await settled(account.address);
const funderEthBefore = await settled(funderAddr);
const ownerEthBefore = await settled(owner.address);

const { local } = await sequence(account.address);
const change = await account.change(
  [
    authorizeActor(key.trustedExecutor(manager), { scope: actorScope.sender }),
    authorizeActor(key.k1(withNonce.address), { scope: actorScope.policy | actorScope.nonce | actorScope.selfPayer, expiry: VALID_UNTIL, policy: session.actorPolicy }),
    authorizeActor(key.k1(noNonce.address), { scope: actorScope.policy | actorScope.selfPayer, expiry: VALID_UNTIL, policy: session.actorPolicy }),
  ],
  { chainId: vibenet.id, sequence: Number(local) },
);
const ar = await waitForTransactionReceipt8130(client, { hash: await sendCalls8130(client, { account, accountChanges: [change], calls: [], nonceKey: 0n, gas: 900_000n }) });
const acctEthAfter = await settled(account.address);
const funderEthAfter = await settled(funderAddr);
const ownerEthAfter = await settled(owner.address);

console.log("=== A) who paid for the account.change (installing 2 session keys)? ===");
console.log("   status", ar.status, "gasUsed", ar.gasUsed);
console.log("   ACCOUNT  paid:", formatEther(acctEthBefore - acctEthAfter), "ETH  <- the smart account itself");
console.log("   funder EOA paid:", formatEther(funderEthBefore - funderEthAfter), "ETH  (.env FUNDER_KEY — only tops the account up, never signs 8130 txs)");
console.log("   owner EOA  paid:", formatEther(ownerEthBefore - ownerEthAfter), "ETH  (admin SIGNS but holds no ETH and pays nothing)");
console.log("   owner EOA balance:", formatEther(await eth(owner.address)), "ETH");
await new Promise((r) => setTimeout(r, 3000));

// ── same question for an ordinary admin-sent call ────────────────────────────
{
  const before = await settled(account.address);
  const h = await sendCalls8130(client, { account, calls: [{ to: USDV, value: 0n, data: xfer(1_000_000n) }], nonceKey: 0n, gas: 400_000n });
  const r = await waitForTransactionReceipt8130(client, { hash: h });
  const after = await settled(account.address);
  console.log("\n   admin-sent transfer: status", r.status, "| ACCOUNT paid", formatEther(before - after), "ETH");
}

// ── B) nonces ────────────────────────────────────────────────────────────────
const nonceAcct = to8130Account({ signer: withNonce, address: account.address, authenticator: canonicalAuthenticators.k1, accountConfigAddress: accountConfig });
const freeAcct = to8130Account({ signer: noNonce, address: account.address, authenticator: canonicalAuthenticators.k1, accountConfigAddress: accountConfig });
// NOTE: the nonce-free channel (NONCE_KEY_MAX) has NO counter at all — viem
// throws if you try to read it. That is the whole point: no counter, so no
// ordering, so an expiry is used instead to stop replay.
const counters = async (label: string) => {
  const [k0, k1] = await Promise.all([
    getTransactionCount8130(client, { address: account.address, nonceKey: 0n }),
    getTransactionCount8130(client, { address: account.address, nonceKey: 1n }),
  ]);
  console.log(`   ${label}: channel0=${k0} channel1=${k1} nonceFree(2^256-1)=<no counter exists>`);
};

console.log("\n=== B1) actor WITH SCOPE_NONCE — sequenced channels ===");
await counters("before      ");
for (let i = 1; i <= 3; i++) {
  const h = await sendCalls8130(client, { account: nonceAcct, calls: [session.executeCall({ target: USDV, value: 0n, data: xfer(1_000_000n) })], nonceKey: 0n, gas: 700_000n });
  const r = await waitForTransactionReceipt8130(client, { hash: h });
  console.log(`   tx${i} on channel 0: status ${r.status}`);
  await new Promise((res) => setTimeout(res, 2000));
}
await counters("after 3 txs ");
// a SECOND channel has its own independent counter
const h2 = await sendCalls8130(client, { account: nonceAcct, calls: [session.executeCall({ target: USDV, value: 0n, data: xfer(1_000_000n) })], nonceKey: 1n, gas: 700_000n });
console.log("   tx on channel 1: status", (await waitForTransactionReceipt8130(client, { hash: h2 })).status);
await new Promise((res) => setTimeout(res, 2000));
await counters("after ch1 tx");

console.log("\n=== B2) actor WITHOUT SCOPE_NONCE — nonce-free only ===");
try {
  await sendCalls8130(client, { account: freeAcct, calls: [session.executeCall({ target: USDV, value: 0n, data: xfer(1_000_000n) })], nonceKey: 0n, gas: 700_000n });
  console.log("   nonceKey 0 (sequenced): ACCEPTED (unexpected)");
} catch (e: any) {
  console.log("   nonceKey 0 (sequenced): REJECTED —", (e.details ?? e.shortMessage ?? e.message).split("\n")[0]);
}
for (let i = 1; i <= 3; i++) {
  // omit nonceKey entirely -> viem picks nonce-free (NONCE_KEY_MAX + expiry)
  const h = await sendCalls8130(client, { account: freeAcct, calls: [session.executeCall({ target: USDV, value: 0n, data: xfer(1_000_000n) })], gas: 700_000n });
  const r = await waitForTransactionReceipt8130(client, { hash: h });
  console.log(`   tx${i} nonce-free: status ${r.status}`);
  await new Promise((res) => setTimeout(res, 2000));
}
await counters("after 3 free");
