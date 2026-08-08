// A6.1 — WHY does adding SCOPE_SENDER to a policy actor kill the transaction?
//
// Earlier: policy|sender|nonce|selfPayer (0x0f) was accepted by the RPC and then
// silently dropped. Is that the SENDER bit itself, or the specific combination?
// Authorize four keys differing only in the SENDER bit and have each attempt the
// same allowed transfer through the manager.
import { parseEther, parseAbi, encodeFunctionData, formatUnits } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import {
  actorScope, authorizeActor, key, defineSessionPolicy, encodeSessionPolicyConfig,
  sendCalls8130, waitForTransactionReceipt8130, to8130Account, canonicalAuthenticators,
  getActorConfig8130,
} from "viem/experimental/eip8130";
import { client, vibenet, USDV } from "../lib/chain.ts";
import { accountConfig, createSmartAccount, deployment, sequence } from "../lib/aa.ts";
import { drip } from "../lib/faucet.ts";

const manager = deployment.policies.manager;
const sessionPolicy = deployment.policies.sessionPolicy;
const ALLOWED = "0x000000000000000000000000000000000000bEEF";
const VALID_UNTIL = BigInt(Math.floor(Date.now() / 1000) + 7 * 86_400);
const erc20 = parseAbi(["function transfer(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"]);
const S = actorScope;

const probes = [
  { name: "policy|nonce|selfPayer          (control, known good)", scope: S.policy | S.nonce | S.selfPayer },
  { name: "policy|sender|nonce|selfPayer   (control + SENDER)", scope: S.policy | S.sender | S.nonce | S.selfPayer },
  { name: "policy|sender|selfPayer         (SENDER, no NONCE)", scope: S.policy | S.sender | S.selfPayer },
  { name: "policy|sender                   (SENDER, no payer bit)", scope: S.policy | S.sender },
];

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
const signers = probes.map(() => privateKeyToAccount(generatePrivateKey()));

const { local } = await sequence(account.address);
const change = await account.change(
  [
    authorizeActor(key.trustedExecutor(manager), { scope: S.sender }),
    ...probes.map((p, i) => authorizeActor(key.k1(signers[i].address), { scope: p.scope, expiry: VALID_UNTIL, policy: session.actorPolicy })),
  ],
  { chainId: vibenet.id, sequence: Number(local) },
);
const ah = await sendCalls8130(client, { account, accountChanges: [change], calls: [], nonceKey: 0n, gas: 1_200_000n });
const ar = await waitForTransactionReceipt8130(client, { hash: ah });
console.log("authorize all 4 + manager: status", ar.status, "gasUsed", ar.gasUsed, "\n");
await new Promise((r) => setTimeout(r, 3000));

for (const [i, p] of probes.entries()) {
  const scopeHex = `0x${p.scope.toString(16).padStart(2, "0")}`;
  // Confirm the scope really stored (an authorize could silently differ).
  const stored = await getActorConfig8130(client, { account: account.address, actorId: key.k1(signers[i].address).actorId, accountConfiguration: accountConfig });
  const acct = to8130Account({ signer: signers[i], address: account.address, authenticator: canonicalAuthenticators.k1, accountConfigAddress: accountConfig });
  const call = session.executeCall({ target: USDV, value: 0n, data: encodeFunctionData({ abi: erc20, functionName: "transfer", args: [ALLOWED, 1_000_000n] }) });
  const ordered = (p.scope & S.nonce) !== 0;
  console.log(`${scopeHex} ${p.name}`);
  console.log(`     stored scope on-chain: 0x${stored.scope.toString(16).padStart(2, "0")} (requested ${scopeHex})`);
  try {
    const h = await sendCalls8130(client, { account: acct, calls: [call], ...(ordered ? { nonceKey: 0n } : {}), gas: 900_000n });
    const r = await waitForTransactionReceipt8130(client, { hash: h });
    console.log(`     MINED status=${r.status} gasUsed=${r.gasUsed}`);
  } catch (e: any) {
    const msg = (e.details ?? e.shortMessage ?? e.message).split("\n")[0];
    console.log(`     FAILED: ${msg}`);
    const m = msg.match(/0x[0-9a-f]{64}/i);
    if (m) {
      await new Promise((res) => setTimeout(res, 8000));
      const late = await client.getTransactionReceipt({ hash: m[0] as `0x${string}` }).catch(() => null);
      console.log(`     late receipt check: ${late ? `MINED status=${late.status}` : "still NO RECEIPT — dropped"}`);
    }
  }
  await new Promise((res) => setTimeout(res, 2000));
}
