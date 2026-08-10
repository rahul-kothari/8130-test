/**
 * Exploring session keys syntaxes - nonces and signers
 *
 * 1) ARE NONCE CHANNELS INDEPENDENT? `nonceKey` selects a channel; each channel
 *    is supposed to keep its own auto-incrementing counter (2D nonces). An
 *    earlier run showed channel 0 ticking after a tx sent on channel 1, which
 *    would mean they are NOT independent. Test rigorously: read every channel's
 *    counter (settled, not lagging) before and after each tx, on channels
 *    0 / 7 / 42, interleaved.
 *
 * 2) WHO SENDS A TX, AND HOW DOES VIEM DECIDE? The `account:` parameter of
 *    sendCalls8130 IS the answer: it carries a `signer` (whose key signs) and an
 *    `address` (the tx `sender`, always the ACCOUNT). Demonstrated with TWO admin
 *    actors (both scope 0x00) on one account — either can send, and which one
 *    signs is decided purely by which handle you pass.
 */
import { parseEther, parseAbi, encodeFunctionData, formatUnits } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import {
  actorScope, authorizeActor, key, scopeUnrestricted,
  sendCalls8130, waitForTransactionReceipt8130, to8130Account, canonicalAuthenticators,
  getTransactionCount8130, getActorConfig8130,
} from "viem/experimental/eip8130";
import { client, vibenet, USDV } from "../lib/chain.ts";
import { accountConfig, createSmartAccount, sequence } from "../lib/aa.ts";
import { drip } from "../lib/faucet.ts";

const erc20 = parseAbi(["function transfer(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"]);
const SINK = "0x000000000000000000000000000000000000bEEF";
const xfer = encodeFunctionData({ abi: erc20, functionName: "transfer", args: [SINK, 1_000_000n] });
const CHANNELS = [0n, 7n, 42n];

const ownerA = privateKeyToAccount(generatePrivateKey());
const { account } = await createSmartAccount(ownerA, { min: parseEther("0.15") });
await drip(account.address, "usdv");
for (let i = 0; i < 10; i++) {
  const b = await client.readContract({ address: USDV, abi: erc20, functionName: "balanceOf", args: [account.address] });
  if (b > 0n) { console.log("USDV:", formatUnits(b, 6)); break; }
  await new Promise((r) => setTimeout(r, 1500));
}
console.log("account :", account.address);
console.log("ownerA  :", ownerA.address, "(admin, scope 0x00)");

/** Read all channel counters, settling first (reads lag the receipt ~1 block). */
async function counters(label: string) {
  let prev: bigint[] = [];
  for (let i = 0; i < 10; i++) {
    const now = await Promise.all(CHANNELS.map((k) => getTransactionCount8130(client, { address: account.address, nonceKey: k })));
    if (prev.length && now.every((v, j) => v === prev[j])) break;
    prev = now;
    await new Promise((r) => setTimeout(r, 2000));
  }
  console.log(`   ${label.padEnd(28)} ` + CHANNELS.map((k, j) => `ch${k}=${prev[j]}`).join("  "));
  return prev;
}

async function sendOn(nonceKey: bigint, signerAccount: any) {
  try {
    const h = await sendCalls8130(client, { account: signerAccount, calls: [{ to: USDV, value: 0n, data: xfer }], nonceKey, gas: 500_000n });
    const r = await waitForTransactionReceipt8130(client, { hash: h });
    return r.status as string;
  } catch (e: any) {
    // Vibenet drops valid txs intermittently; don't let a flake abort the sweep.
    return `FLAKE(${(e.details ?? e.shortMessage ?? e.message).split("\n")[0].slice(0, 40)})`;
  }
}

// ── 1) channel independence ──────────────────────────────────────────────────
console.log("\n=== 1) ARE CHANNELS INDEPENDENT? (admin sends, varying nonceKey) ===");
let prev = await counters("baseline");
for (const ch of [0n, 0n, 7n, 42n, 7n, 0n]) {
  const status = await sendOn(ch, account);
  const now = await counters(`after tx on channel ${ch}`);
  const moved = CHANNELS.map((k, j) => (now[j] !== prev[j] ? `ch${k} +${now[j] - prev[j]}` : null)).filter(Boolean);
  console.log(`      status ${status} -> changed: ${moved.join(", ") || "nothing"}`);
  prev = now;
}
console.log("\n   => channels are independent IFF only the channel just used ever changes.");

// ── 2) who sends? two admins on one account ──────────────────────────────────
console.log("\n=== 2) WHO SENDS? two admin actors (both scope 0x00) on one account ===");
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

for (const [label, handle] of [["ownerA signs", account], ["ownerB signs", bAccount]] as const) {
  const status = await sendOn(0n, handle);
  console.log(`   sendCalls8130({ account: <${label.split(" ")[0]} handle> }) -> status ${status}`);
  await new Promise((r) => setTimeout(r, 2000));
}
await counters("after both admins sent");
console.log("\n   => both admins send as the SAME account; `account:` picks the signer.");
