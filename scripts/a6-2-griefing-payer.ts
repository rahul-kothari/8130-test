// A6.2 — sponsored griefing, measured precisely.
//
// A doomed session-key tx (policy will reject it) still MINES with status 0x0, so
// somebody pays for the wasted block space. Watch BOTH the payer's and the
// account's ETH across a rejected sponsored tx. Balance reads lag the receipt, so
// settle to a stable value before and after instead of reading immediately.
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

/** Poll until the balance stops changing — reads lag the receipt by ~1 block. */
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

const owner = privateKeyToAccount(generatePrivateKey());
const { account } = await createSmartAccount(owner, { min: parseEther("0.06") });
console.log("account:", account.address);
await drip(account.address, "usdv");
for (let i = 0; i < 10; i++) {
  const b = await client.readContract({ address: USDV, abi: erc20, functionName: "balanceOf", args: [account.address] });
  if (b > 0n) { console.log("USDV   :", formatUnits(b, 6)); break; }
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
    authorizeActor(key.k1(sk.address), { scope: actorScope.policy | actorScope.nonce, expiry: VALID_UNTIL, policy: session.actorPolicy }),
  ],
  { chainId: vibenet.id, sequence: Number(local) },
);
const ar = await waitForTransactionReceipt8130(client, { hash: await sendCalls8130(client, { account, accountChanges: [change], calls: [], nonceKey: 0n, gas: 900_000n }) });
console.log("authorize: status", ar.status);
await new Promise((r) => setTimeout(r, 3000));
const acct = to8130Account({ signer: sk, address: account.address, authenticator: canonicalAuthenticators.k1, accountConfigAddress: accountConfig });

// Discover the payer address from a legitimate sponsored tx first.
const good = await sendSponsoredCalls(client, {
  account: acct, payerClient,
  calls: [session.executeCall({ target: USDV, value: 0n, data: xfer(ALLOWED, 1_000_000n) })],
  gas: 2_000_000n, context: { flow: "transact" },
});
const goodReceipt = await waitForTransactionReceipt8130(client, { hash: good.transactionHash });
const goodTx: any = await getTransaction8130(client, { hash: good.transactionHash });
const PAYER = (goodTx?.payer ?? "0x") as `0x${string}`;
console.log("\nlegit sponsored tx: status", goodReceipt.status, "| payer", PAYER);

console.log("\n=== doomed sponsored tx (policy rejects: wrong recipient) ===");
const pBefore = await settled(PAYER);
const aBefore = await settled(account.address);
console.log("before -> payer:", formatEther(pBefore), "| account:", formatEther(aBefore));

try {
  const bad = await sendSponsoredCalls(client, {
    account: acct, payerClient,
    calls: [session.executeCall({ target: USDV, value: 0n, data: xfer(STRANGER, 1_000_000n) })],
    gas: 2_000_000n, context: { flow: "transact" },
  });
  const r = await waitForTransactionReceipt8130(client, { hash: bad.transactionHash });
  const pAfter = await settled(PAYER);
  const aAfter = await settled(account.address);
  console.log("MINED status=" + r.status, "gasUsed=" + r.gasUsed, "hash", bad.transactionHash);
  console.log("after  -> payer:", formatEther(pAfter), "| account:", formatEther(aAfter));
  console.log("\nPAYER   paid:", formatEther(pBefore - pAfter), "ETH");
  console.log("ACCOUNT paid:", formatEther(aBefore - aAfter), "ETH");
  console.log(pBefore - pAfter > 0n
    ? ">>> The PAYER funded a transaction the policy was always going to reject."
    : ">>> The payer did NOT pay — the account did, or the tx never cost the payer.");
} catch (e: any) {
  console.log("REFUSED BEFORE BROADCAST:", (e.details ?? e.shortMessage ?? e.message).split("\n")[0]);
  console.log(">>> The payer simulated and declined — payer is protected.");
}
