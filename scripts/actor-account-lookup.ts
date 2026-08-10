/**
 * Nomenclature: ACCOUNT = the 8130 smart account. 
 * ACTOR = a key/EOA/contract allowed to act on it.
 * Account can have multiple actors (session keys etc)
 * 
 * Q: Can you go actor -> account, and account -> actor? And is there an audit log?
 *
 * Config state is stored in the AccountConfiguration system contract, keyed by
 * (account, actorId). Every read (isActor / getActorConfig / getPolicy) needs an
 * actorId you ALREADY have — there is no "list" function in either direction.
 *
 * But both event topics are indexed:
 *     ActorAuthorized(address indexed account, bytes32 indexed actorId, bytes actorData)
 *     ActorRevoked   (address indexed account, bytes32 indexed actorId)
 * so logs can be filtered by EITHER side. This script proves both directions and
 * checks whether the events give a usable audit log.
 *
 * Setup: authorize the SAME session key on TWO different accounts, revoke it from
 * one, then query by actorId (reverse) and by account (forward).
 */
import { parseEther, parseAbiItem, slice, toEventSelector, type Address, type Hex } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import {
  actorScope, authorizeActor, revokeActor, key, defineSessionPolicy, encodeSessionPolicyConfig,
  sendCalls8130, waitForTransactionReceipt8130, isActor8130,
} from "viem/experimental/eip8130";
import { client, vibenet, USDV } from "../lib/chain.ts";
import { accountConfig, createSmartAccount, deployment, sequence } from "../lib/aa.ts";

const manager = deployment.policies.manager;
const VALID_UNTIL = BigInt(Math.floor(Date.now() / 1000) + 7 * 86_400);
const authorizedEvt = parseAbiItem("event ActorAuthorized(address indexed account, bytes32 indexed actorId, bytes actorData)");
const revokedEvt = parseAbiItem("event ActorRevoked(address indexed account, bytes32 indexed actorId)");

// ONE session key, reused on two different accounts.
const sessionSigner = privateKeyToAccount(generatePrivateKey());
const sessionActor = key.k1(sessionSigner.address);
console.log("session key (the ACTOR):", sessionSigner.address);
console.log("its actorId            :", sessionActor.actorId, "\n");

async function buildAccount(label: string) {
  const owner = privateKeyToAccount(generatePrivateKey());
  const { account } = await createSmartAccount(owner, { min: parseEther("0.05") });
  const policyConfig = encodeSessionPolicyConfig({
    tokenLimits: [{ token: USDV, limit: 100_000_000n, period: 604_800n }],
    callScopes: [{ target: USDV, selectorRules: [{ selector: "0xa9059cbb", recipients: ["0x000000000000000000000000000000000000bEEF"] }] }],
  });
  // The commitment binds the ACCOUNT, so the same rules give a different
  // commitment per account — the key is shared, the policy identity is not.
  const session = defineSessionPolicy({
    account: account.address, policy: deployment.policies.sessionPolicy, manager, policyConfig, validUntil: VALID_UNTIL,
  });
  const { local } = await sequence(account.address);
  const change = await account.change(
    [
      authorizeActor(key.trustedExecutor(manager), { scope: actorScope.sender }),
      authorizeActor(sessionActor, { scope: actorScope.policy | actorScope.nonce | actorScope.selfPayer, expiry: VALID_UNTIL, policy: session.actorPolicy }),
    ],
    { chainId: vibenet.id, sequence: Number(local) },
  );
  const r = await waitForTransactionReceipt8130(client, { hash: await sendCalls8130(client, { account, accountChanges: [change], calls: [], nonceKey: 0n, gas: 900_000n }) });
  console.log(`${label}: ${account.address} | owner ${owner.address} | authorize ${r.status} | commitment ${session.commitment}`);
  return { account, owner };
}

const A = await buildAccount("account A");
const B = await buildAccount("account B");

// Revoke the shared key from B only, so the audit log has something to show.
await new Promise((r) => setTimeout(r, 3000));
const { local: bSeq } = await sequence(B.account.address);
const revokeChange = await B.account.change([revokeActor(sessionActor)], { chainId: vibenet.id, sequence: Number(bSeq) });
const rr = await waitForTransactionReceipt8130(client, { hash: await sendCalls8130(client, { account: B.account, accountChanges: [revokeChange], calls: [], nonceKey: 0n, gas: 600_000n }) });
console.log("revoked the shared key from account B:", rr.status);
await new Promise((r) => setTimeout(r, 3000));

// Paged scan — the RPC caps eth_getLogs at 100k blocks.
const head = await client.getBlockNumber();
const SPAN = 100_000n;
async function scan(event: any, args: any) {
  const out: any[] = [];
  for (let from = 0n; from <= head; from += SPAN) {
    const to = from + SPAN - 1n > head ? head : from + SPAN - 1n;
    out.push(...(await client.getLogs({ address: accountConfig, event, args, fromBlock: from, toBlock: to })));
  }
  return out;
}

console.log("\n=== 2. ACTOR -> ACCOUNTS (reverse lookup: 'where can this key act?') ===");
// viem gets a wildcard-then-value topic filter wrong BOTH ways: `args:{actorId}`
// returns 0 logs, and an explicit `topics:[sig, null, actorId]` returns EVERY
// log (the filter is dropped). The node itself handles it correctly, so go
// around viem with a raw eth_getLogs request.
const AUTHORIZED_SIG = toEventSelector("ActorAuthorized(address,bytes32,bytes)");
async function scanRaw(topics: (Hex | null)[]) {
  const out: any[] = [];
  for (let from = 0n; from <= head; from += SPAN) {
    const to = from + SPAN - 1n > head ? head : from + SPAN - 1n;
    const logs = (await client.request({
      method: "eth_getLogs",
      params: [{ address: accountConfig, topics, fromBlock: `0x${from.toString(16)}`, toBlock: `0x${to.toString(16)}` }],
    } as any)) as any[];
    out.push(...logs);
  }
  return out;
}
const viemAttempt = await scan(authorizedEvt, { actorId: sessionActor.actorId });
const viemTopics = await scanRaw([AUTHORIZED_SIG]); // everything, for contrast
const byActor = await scanRaw([AUTHORIZED_SIG, null, sessionActor.actorId]);
console.log(`viem args:{actorId}        -> ${viemAttempt.length} logs   <- WRONG (viem drops the filter)`);
console.log(`raw eth_getLogs, no filter -> ${viemTopics.length} logs   (all ActorAuthorized ever)`);
console.log(`raw eth_getLogs by actorId -> ${byActor.length} logs   <- correct`);
const seen = new Set<Address>();
for (const l of byActor) seen.add(`0x${l.topics[1].slice(26)}` as Address);
for (const acct of seen) {
  const stillBound = await isActor8130(client, { account: acct, actorId: sessionActor.actorId, accountConfiguration: accountConfig });
  console.log(`   account ${acct}  -> still authorized? ${stillBound}`);
}
console.log("=> the protocol DOES support actor -> accounts: actorId is an indexed topic.");

console.log("\n=== 3. ACCOUNT -> ACTORS (forward lookup) ===");
for (const [label, acct] of [["A", A.account.address], ["B", B.account.address]] as const) {
  const logs = await scan(authorizedEvt, { account: acct });
  const revs = await scan(revokedEvt, { account: acct });
  const liveSet = new Map<Hex, bigint>();
  for (const l of logs) liveSet.set(l.args.actorId as Hex, l.blockNumber!);
  for (const l of revs) liveSet.delete(l.args.actorId as Hex);
  console.log(`   account ${label} ${acct}: ${logs.length} authorized, ${revs.length} revoked, ${liveSet.size} live`);
  for (const [actorId] of liveSet) console.log(`      live actor ${slice(actorId, 0, 20)}`);
}

console.log("\n=== AUDIT LOG / CHANGELOG for account B ===");
const bAuth = await scan(authorizedEvt, { account: B.account.address });
const bRev = await scan(revokedEvt, { account: B.account.address });
const timeline = [
  ...bAuth.map((l) => ({ block: l.blockNumber!, tx: l.transactionHash, kind: "AUTHORIZED", actorId: l.args.actorId as Hex })),
  ...bRev.map((l) => ({ block: l.blockNumber!, tx: l.transactionHash, kind: "REVOKED   ", actorId: l.args.actorId as Hex })),
].sort((x, y) => Number(x.block - y.block));
for (const e of timeline) console.log(`   block ${e.block}  ${e.kind}  ${slice(e.actorId, 0, 20)}  tx ${e.tx?.slice(0, 18)}…`);
console.log("=> a full changelog IS reconstructible: every authorize/revoke is an event with block + tx.");
