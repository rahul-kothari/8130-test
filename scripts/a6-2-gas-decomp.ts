// A6.2 — where do the ~70k extra gas of a session-key tx actually go?
//
// No tracing RPC on Vibenet, so measure by differences instead of guessing.
// One account, two session keys with DIFFERENT-SIZED policies:
//   direct        admin sends the transfer itself           -> baseline
//   M #1          small policy (544 B), first spend         -> cold spend slot
//   M #2          small policy, second spend, same period   -> warm spend slot
//   L #1          large policy (2112 B), first spend        -> cold, bigger calldata
// Then: (M1-direct) = total overhead · (M1-M2) = cold-vs-warm SSTORE ·
//       (L1-M1) = cost of 1568 extra rule bytes.
import { parseEther, parseAbi, encodeFunctionData, formatUnits, size, type Hex, type Address } from "viem";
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
const TRANSFER = "0xa9059cbb" as Hex;
const ALLOWED = "0x000000000000000000000000000000000000bEEF";
const LIMIT = 100_000_000n, PERIOD = 604_800n;
const VALID_UNTIL = BigInt(Math.floor(Date.now() / 1000) + 7 * 86_400);
const erc20 = parseAbi(["function transfer(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"]);
const addr = (i: number): Address => `0x${i.toString(16).padStart(40, "0")}` as Address;
const xfer = (amt: bigint) => encodeFunctionData({ abi: erc20, functionName: "transfer", args: [ALLOWED, amt] });
const zeros = (h: Hex) => (h.slice(2).match(/.{2}/g) ?? []).filter((b) => b === "00").length;
const cdGas = (h: Hex) => { const z = zeros(h); return z * 4 + (size(h) - z) * 16; };

const owner = privateKeyToAccount(generatePrivateKey());
const { account } = await createSmartAccount(owner, { min: parseEther("0.12") });
console.log("account:", account.address);
await drip(account.address, "usdv");
for (let i = 0; i < 10; i++) {
  const b = await client.readContract({ address: USDV, abi: erc20, functionName: "balanceOf", args: [account.address] });
  if (b > 0n) { console.log("USDV   :", formatUnits(b, 6)); break; }
  await new Promise((r) => setTimeout(r, 1500));
}

const cfgM = encodeSessionPolicyConfig({
  tokenLimits: [{ token: USDV, limit: LIMIT, period: PERIOD }],
  callScopes: [{ target: USDV, selectorRules: [{ selector: TRANSFER, recipients: [ALLOWED] }] }],
});
const cfgL = encodeSessionPolicyConfig({
  tokenLimits: [{ token: USDV, limit: LIMIT, period: PERIOD }],
  callScopes: [{ target: USDV, selectorRules: [{ selector: TRANSFER, recipients: [ALLOWED, ...Array.from({ length: 49 }, (_, i) => addr(i + 1))] }] }],
});
const sM = defineSessionPolicy({ account: account.address, policy: sessionPolicy, manager, policyConfig: cfgM, validUntil: VALID_UNTIL });
const sL = defineSessionPolicy({ account: account.address, policy: sessionPolicy, manager, policyConfig: cfgL, validUntil: VALID_UNTIL });
const kM = privateKeyToAccount(generatePrivateKey());
const kL = privateKeyToAccount(generatePrivateKey());
const SCOPE = actorScope.policy | actorScope.nonce | actorScope.selfPayer;

const { local } = await sequence(account.address);
const change = await account.change(
  [
    authorizeActor(key.trustedExecutor(manager), { scope: actorScope.sender }),
    authorizeActor(key.k1(kM.address), { scope: SCOPE, expiry: VALID_UNTIL, policy: sM.actorPolicy }),
    authorizeActor(key.k1(kL.address), { scope: SCOPE, expiry: VALID_UNTIL, policy: sL.actorPolicy }),
  ],
  { chainId: vibenet.id, sequence: Number(local) },
);
const ah = await sendCalls8130(client, { account, accountChanges: [change], calls: [], nonceKey: 0n, gas: 900_000n });
const ar = await waitForTransactionReceipt8130(client, { hash: ah });
console.log("authorize (manager + 2 session keys):", ar.gasUsed, "gas\n");
await new Promise((r) => setTimeout(r, 3000));

const acctM = to8130Account({ signer: kM, address: account.address, authenticator: canonicalAuthenticators.k1, accountConfigAddress: accountConfig });
const acctL = to8130Account({ signer: kL, address: account.address, authenticator: canonicalAuthenticators.k1, accountConfigAddress: accountConfig });

const results: Record<string, bigint> = {};
async function run(label: string, account: any, call: { to: Address; value: bigint; data: Hex }) {
  const h = await sendCalls8130(client, { account, calls: [call], nonceKey: 0n, gas: 900_000n });
  const r = await waitForTransactionReceipt8130(client, { hash: h });
  results[label] = r.gasUsed;
  console.log(`${label.padEnd(10)} status=${r.status} gasUsed=${r.gasUsed} (${Number(r.gasUsed)}) calldata=${size(call.data)}B -> ${cdGas(call.data)} gas`);
  await new Promise((res) => setTimeout(res, 2000));
}

console.log("=== measurements ===");
await run("direct", account, { to: USDV, value: 0n, data: xfer(1_000_000n) });
await run("M#1", acctM, sM.executeCall({ target: USDV, value: 0n, data: xfer(1_000_000n) }));
await run("M#2", acctM, sM.executeCall({ target: USDV, value: 0n, data: xfer(1_000_000n) }));
await run("L#1", acctL, sL.executeCall({ target: USDV, value: 0n, data: xfer(1_000_000n) }));

const n = (k: string) => Number(results[k]);
console.log("\n=== decomposition ===");
console.log(`total policy overhead   (M#1 - direct) = ${n("M#1") - n("direct")} gas`);
console.log(`  of which calldata     (${cdGas(sM.executeCall({ target: USDV, value: 0n, data: xfer(1_000_000n) }).data)} - ${cdGas(xfer(1_000_000n))}) = ${cdGas(sM.executeCall({ target: USDV, value: 0n, data: xfer(1_000_000n) }).data) - cdGas(xfer(1_000_000n))} gas`);
console.log(`  cold vs warm spend slot (M#1 - M#2)  = ${n("M#1") - n("M#2")} gas   <- SSTORE 0->nonzero vs update`);
console.log(`steady-state overhead   (M#2 - direct) = ${n("M#2") - n("direct")} gas   <- what every later tx costs`);
console.log(`1568 extra rule bytes   (L#1 - M#1)    = ${n("L#1") - n("M#1")} gas`);
console.log(`  its calldata share                    = ${cdGas(sL.executeCall({ target: USDV, value: 0n, data: xfer(1_000_000n) }).data) - cdGas(sM.executeCall({ target: USDV, value: 0n, data: xfer(1_000_000n) }).data)} gas`);
