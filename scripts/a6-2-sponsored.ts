// A6.2 — sponsorship + the sponsored-griefing test.
//
// A session key holds no ETH; it only SIGNS. The tx `sender` is the ACCOUNT, and
// gas comes from the `payer`. So SCOPE_SELF_PAYER doesn't mean "the key has
// funds" — it means "this actor may make the ACCOUNT pay its own gas".
// Prediction: a key WITHOUT selfPayer is not broken, it's sponsored-only.
//
// Tests:
//   1. policy|nonce (NO selfPayer), SPONSORED           -> should work
//   2. policy|nonce (NO selfPayer), self-paid           -> known: scope insufficient
//   3. policy|nonce|selfPayer, self-paid                -> control
//   4. SPONSORED tx that the policy REJECTS             -> who eats the gas?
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
const payer = createPayerClient({ url: PAYER_URL });

const owner = privateKeyToAccount(generatePrivateKey());
const { account } = await createSmartAccount(owner, { min: parseEther("0.06") });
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

const noPay = privateKeyToAccount(generatePrivateKey());   // policy|nonce
const selfPay = privateKeyToAccount(generatePrivateKey()); // policy|nonce|selfPayer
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
console.log("authorize: status", ar.status, "\n");
await new Promise((r) => setTimeout(r, 3000));

const noPayAcct = to8130Account({ signer: noPay, address: account.address, authenticator: canonicalAuthenticators.k1, accountConfigAddress: accountConfig });
const selfPayAcct = to8130Account({ signer: selfPay, address: account.address, authenticator: canonicalAuthenticators.k1, accountConfigAddress: accountConfig });
const ethOf = (a: string) => client.getBalance({ address: a as `0x${string}` });

console.log("=== 1. policy|nonce (NO selfPayer), SPONSORED by the hosted payer ===");
const acctBefore = await ethOf(account.address);
try {
  const { transactionHash } = await sendSponsoredCalls(client, {
    account: noPayAcct, payerClient: payer,
    calls: [session.executeCall({ target: USDV, value: 0n, data: xfer(ALLOWED, 1_000_000n) })],
    gas: 2_000_000n, context: { flow: "transact" },
  });
  const r = await waitForTransactionReceipt8130(client, { hash: transactionHash });
  const tx = await getTransaction8130(client, { hash: transactionHash }).catch(() => null);
  const acctAfter = await ethOf(account.address);
  console.log("   MINED status=" + r.status, "gasUsed=" + r.gasUsed);
  console.log("   tx payer :", (tx as any)?.payer ?? "(not exposed)", "| sender:", (tx as any)?.sender ?? account.address);
  console.log("   account ETH before/after:", formatEther(acctBefore), "/", formatEther(acctAfter), "-> account paid:", formatEther(acctBefore - acctAfter));
} catch (e: any) {
  console.log("   FAILED:", (e.details ?? e.shortMessage ?? e.message).split("\n")[0]);
}

console.log("\n=== 2. same key, SELF-PAID (no payer) ===");
try {
  const h = await sendCalls8130(client, { account: noPayAcct, calls: [session.executeCall({ target: USDV, value: 0n, data: xfer(ALLOWED, 1_000_000n) })], nonceKey: 0n, gas: 900_000n });
  const r = await waitForTransactionReceipt8130(client, { hash: h });
  console.log("   MINED status=" + r.status, "gasUsed=" + r.gasUsed);
} catch (e: any) {
  console.log("   FAILED:", (e.details ?? e.shortMessage ?? e.message).split("\n")[0]);
}

console.log("\n=== 3. control: policy|nonce|selfPayer, SELF-PAID ===");
{
  const before = await ethOf(account.address);
  const h = await sendCalls8130(client, { account: selfPayAcct, calls: [session.executeCall({ target: USDV, value: 0n, data: xfer(ALLOWED, 1_000_000n) })], nonceKey: 0n, gas: 900_000n });
  const r = await waitForTransactionReceipt8130(client, { hash: h });
  const after = await ethOf(account.address);
  console.log("   MINED status=" + r.status, "gasUsed=" + r.gasUsed, "| account paid:", formatEther(before - after), "ETH");
}

console.log("\n=== 4. GRIEFING: sponsored tx that the POLICY REJECTS (wrong recipient) ===");
{
  const before = await ethOf(account.address);
  try {
    const { transactionHash } = await sendSponsoredCalls(client, {
      account: noPayAcct, payerClient: payer,
      calls: [session.executeCall({ target: USDV, value: 0n, data: xfer(STRANGER, 1_000_000n) })],
      gas: 2_000_000n, context: { flow: "transact" },
    });
    const r = await waitForTransactionReceipt8130(client, { hash: transactionHash });
    const after = await ethOf(account.address);
    console.log("   MINED status=" + r.status, "gasUsed=" + r.gasUsed);
    console.log("   account ETH delta:", formatEther(before - after), "-> if 0, the PAYER ate the gas for a doomed tx");
  } catch (e: any) {
    console.log("   FAILED:", (e.details ?? e.shortMessage ?? e.message).split("\n")[0]);
    console.log("   (payer refused up-front = payer protected)");
  }
}
