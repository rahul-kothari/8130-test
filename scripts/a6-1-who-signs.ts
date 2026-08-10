/**
 * WHO SENDS A TX, AND HOW DOES VIEM DECIDE?
 *
 * The `account:` parameter of sendCalls8130 IS the answer. It carries:
 *    signer  -> whose key produces the signature
 *    address -> the tx `sender` field, which is ALWAYS the 8130 account
 * A signing key is never the sender and never pays; it only signs. So "who sends"
 * is decided purely by which handle you pass, not by any separate setting.
 *
 * Shown below with TWO admin actors (both scope 0x00) on one account: same
 * `address`, different `signer`, both send successfully. That is the 1-of-N model
 * from A4 - either admin acts unilaterally and fully. A session key handle has the
 * exact same shape; it just carries a restricted scope and a policy.
 *
 * ── NONCES (tested separately; the protocol assigns them, you don't) ──────────
 * You never pass a nonce VALUE. `nonceKey` selects a CHANNEL, and each channel
 * keeps its own counter that the protocol auto-increments.
 *   - Channels are INDEPENDENT: a tx on channel 7 does not touch channel 0's
 *     counter. (An apparent cross-talk turned out to be stale RPC reads - channel
 *     0 once read 4 then 3, and a nonce cannot decrease.) So give each session key
 *     its own channel and they never block each other's ordering.
 *   - Within a channel, ordering is strict: tx N+1 cannot land before tx N.
 *   - An actor needs SCOPE_NONCE to use a sequenced channel at all. Without it
 *     it is confined to NONCE-FREE mode (nonceKey = 2^256-1), which has NO counter
 *     - reading one throws. Replay protection there comes from a short tx EXPIRY
 *     instead of ordering, which is also why a lapsed expiry surfaces as the
 *     misleading "transaction type not supported".
 *   - Practical rule: don't read nonces to manage them. Pass a channel and let the
 *     protocol assign the counter.
 */
import { parseEther, parseAbi, encodeFunctionData, formatUnits } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import {
  authorizeActor, key, scopeUnrestricted,
  sendCalls8130, waitForTransactionReceipt8130, to8130Account, canonicalAuthenticators,
  getActorConfig8130,
} from "viem/experimental/eip8130";
import { client, vibenet, USDV } from "../lib/chain.ts";
import { accountConfig, createSmartAccount, sequence } from "../lib/aa.ts";
import { drip } from "../lib/faucet.ts";

const erc20 = parseAbi(["function transfer(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"]);
const SINK = "0x000000000000000000000000000000000000bEEF";
const xfer = encodeFunctionData({ abi: erc20, functionName: "transfer", args: [SINK, 1_000_000n] });

const ownerA = privateKeyToAccount(generatePrivateKey());
const { account } = await createSmartAccount(ownerA, { min: parseEther("0.1") });
await drip(account.address, "usdv");
for (let i = 0; i < 10; i++) {
  const b = await client.readContract({ address: USDV, abi: erc20, functionName: "balanceOf", args: [account.address] });
  if (b > 0n) { console.log("USDV:", formatUnits(b, 6)); break; }
  await new Promise((r) => setTimeout(r, 1500));
}
console.log("account :", account.address);
console.log("ownerA  :", ownerA.address, "(admin, scope 0x00)");

async function send(signerAccount: any) {
  try {
    const h = await sendCalls8130(client, { account: signerAccount, calls: [{ to: USDV, value: 0n, data: xfer }], nonceKey: 0n, gas: 500_000n });
    return (await waitForTransactionReceipt8130(client, { hash: h })).status as string;
  } catch (e: any) {
    // Vibenet drops valid txs intermittently; don't let a flake abort the run.
    return `FLAKE(${(e.details ?? e.shortMessage ?? e.message).split("\n")[0].slice(0, 40)})`;
  }
}

console.log("\n=== two admin actors (both scope 0x00) on one account ===");
const ownerB = privateKeyToAccount(generatePrivateKey());
const { local } = await sequence(account.address);
const change = await account.change(
  [authorizeActor(key.k1(ownerB.address), { scope: scopeUnrestricted })],
  { chainId: vibenet.id, sequence: Number(local) },
);
const ar = await waitForTransactionReceipt8130(client, { hash: await sendCalls8130(client, { account, accountChanges: [change], calls: [], nonceKey: 0n, gas: 500_000n }) });
console.log("   authorized ownerB as a 2nd admin:", ownerB.address, "| status", ar.status);
await new Promise((r) => setTimeout(r, 3000));

for (const [label, addr] of [["ownerA", ownerA.address], ["ownerB", ownerB.address]] as const) {
  const cfg = await getActorConfig8130(client, { account: account.address, actorId: key.k1(addr).actorId, accountConfiguration: accountConfig });
  console.log(`   ${label} ${addr} -> scope 0x${cfg.scope.toString(16).padStart(2, "0")} (admin = 0x00)`);
}

// `account` (from createSmartAccount) already carries signer = ownerA.
// For ownerB we build a handle explicitly. The ONLY difference is `signer`.
const bAccount = to8130Account({ signer: ownerB, address: account.address, authenticator: canonicalAuthenticators.k1, accountConfigAddress: accountConfig });
console.log(`\n   handle A: signer=${(account as any).signer?.address ?? ownerA.address}  address=${account.address}`);
console.log(`   handle B: signer=${ownerB.address}  address=${bAccount.address}`);
console.log("   ^ same `address` (the tx sender) — different `signer` (who signs)\n");

for (const [label, handle] of [["ownerA", account], ["ownerB", bAccount]] as const)
  console.log(`   sendCalls8130({ account: <${label} handle> }) -> status ${await send(handle)}`);

console.log("\n   => both admins send as the SAME account; `account:` picks the signer.");
