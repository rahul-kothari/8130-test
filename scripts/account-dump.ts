// Dump EVERYTHING the protocol knows about an 8130 account.
//
// There is no "getAccount()" and no way to LIST actors — the config contract only
// answers questions about an actorId you already know. So the only way to
// enumerate an account is to replay its ActorAuthorized/ActorRevoked events and
// rebuild the set yourself. That's what this does, then reads each actor's live
// config, plus sequences, lock state, nonce, code and balances.
//
// Usage: node scripts/account-dump.ts [address]
//        with no address it creates + configures a fresh account, then dumps it.
import { parseEther, parseAbi, formatEther, formatUnits, parseAbiItem, slice, size, type Address, type Hex } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import {
  actorScope, authorizeActor, key, defineSessionPolicy, encodeSessionPolicyConfig,
  sendCalls8130, waitForTransactionReceipt8130, getActorConfig8130, getPolicy8130,
  getConfigSequence8130, getLockStatus8130, getTransactionCount8130,
} from "viem/experimental/eip8130";
import { client, vibenet, USDV } from "../lib/chain.ts";
import { accountConfig, createSmartAccount, deployment, sequence } from "../lib/aa.ts";

const erc20 = parseAbi(["function balanceOf(address) view returns (uint256)"]);
const j = (v: unknown) => JSON.stringify(v, (k, x) => (typeof x === "bigint" ? String(x) : x), 2);
let target = process.argv[2] as Address | undefined;

// ── build a fresh, fully-configured account if none was given ────────────────
if (!target) {
  const owner = privateKeyToAccount(generatePrivateKey());
  const { account } = await createSmartAccount(owner, { min: parseEther("0.05") });
  const sessionSigner = privateKeyToAccount(generatePrivateKey());
  const policyConfig = encodeSessionPolicyConfig({
    tokenLimits: [{ token: USDV, limit: 100_000_000n, period: 604_800n }],
    callScopes: [{ target: USDV, selectorRules: [{ selector: "0xa9059cbb", recipients: ["0x000000000000000000000000000000000000bEEF"] }] }],
  });
  const session = defineSessionPolicy({
    account: account.address, policy: deployment.policies.sessionPolicy,
    manager: deployment.policies.manager, policyConfig,
    validUntil: BigInt(Math.floor(Date.now() / 1000) + 7 * 86_400),
  });
  const { local } = await sequence(account.address);
  const change = await account.change(
    [
      authorizeActor(key.trustedExecutor(deployment.policies.manager), { scope: actorScope.sender }),
      authorizeActor(key.k1(sessionSigner.address), {
        scope: actorScope.policy | actorScope.nonce | actorScope.selfPayer,
        expiry: BigInt(Math.floor(Date.now() / 1000) + 7 * 86_400),
        policy: session.actorPolicy,
      }),
    ],
    { chainId: vibenet.id, sequence: Number(local) },
  );
  const r = await waitForTransactionReceipt8130(client, { hash: await sendCalls8130(client, { account, accountChanges: [change], calls: [], nonceKey: 0n, gas: 900_000n }) });
  console.log("built a fresh account for the dump — owner", owner.address, "| session key", sessionSigner.address, "| authorize status", r.status, "\n");
  await new Promise((res) => setTimeout(res, 3000));
  target = account.address;
}

console.log("=".repeat(78));
console.log("ACCOUNT", target);
console.log("=".repeat(78));

// ── 1. chain-level facts ─────────────────────────────────────────────────────
const [code, eth, usdvBal] = await Promise.all([
  client.getCode({ address: target }),
  client.getBalance({ address: target }),
  client.readContract({ address: USDV, abi: erc20, functionName: "balanceOf", args: [target] }).catch(() => 0n),
]);
console.log("\n--- chain ---");
console.log("code      :", code && code !== "0x" ? `${size(code)} bytes` : "none", code && code !== "0x" ? code : "");
console.log("ETH       :", formatEther(eth));
console.log("USDV      :", formatUnits(usdvBal, 6));

// ── 2. account-level config ──────────────────────────────────────────────────
const [seq, lock] = await Promise.all([
  getConfigSequence8130(client, { account: target, accountConfiguration: accountConfig }),
  getLockStatus8130(client, { account: target, accountConfiguration: accountConfig }).catch((e) => `ERR ${e.shortMessage ?? e.message}`),
]);
console.log("\n--- account config ---");
console.log("sequences :", j(seq), "(local = this chain, multichain = chainId 0 channel)");
console.log("lock      :", j(lock));
for (const nonceKey of [0n]) {
  const n = await getTransactionCount8130(client, { address: target, nonceKey }).catch((e) => `ERR ${e.shortMessage ?? e.message}`);
  console.log(`nonce[key=${nonceKey}] :`, typeof n === "string" ? n : String(n));
}

// ── 3. enumerate actors from EVENTS (there is no list function) ──────────────
const authorized = parseAbiItem("event ActorAuthorized(address indexed account, bytes32 indexed actorId, bytes actorData)");
const revoked = parseAbiItem("event ActorRevoked(address indexed account, bytes32 indexed actorId)");
// The RPC caps eth_getLogs at 100k blocks, so a full history scan must be paged.
const head = await client.getBlockNumber();
const SPAN = 100_000n;
async function scan(event: typeof authorized | typeof revoked) {
  const out: any[] = [];
  let windows = 0;
  for (let from = 0n; from <= head; from += SPAN) {
    const to = from + SPAN - 1n > head ? head : from + SPAN - 1n;
    out.push(...(await client.getLogs({ address: accountConfig, event, args: { account: target }, fromBlock: from, toBlock: to })));
    windows++;
  }
  return { out, windows };
}
const a = await scan(authorized);
const r2 = await scan(revoked);
const authLogs = a.out, revLogs = r2.out;
console.log(`\n--- actor history (from events; ${authLogs.length} authorize, ${revLogs.length} revoke) ---`);
console.log(`(needed ${a.windows + r2.windows} paged eth_getLogs calls — the RPC caps each at ${SPAN} blocks)`);

const live = new Map<Hex, { actorData: Hex; block: bigint }>();
for (const l of authLogs) live.set(l.args.actorId as Hex, { actorData: l.args.actorData as Hex, block: l.blockNumber! });
for (const l of revLogs) live.delete(l.args.actorId as Hex);

for (const [actorId, { actorData, block }] of live) {
  // actorData is tightly packed:
  //   authenticator(20) || scope(1) || expiry(6) || reserved(5)   = 32 B
  //   + manager(20) || commitment(32) when SCOPE_POLICY is set    = 84 B
  const auth = slice(actorData, 0, 20);
  const scope = Number(slice(actorData, 20, 21));
  const expiry = BigInt(slice(actorData, 21, 27));
  const hasPolicy = size(actorData) > 32;

  const [cfg, pol] = await Promise.all([
    getActorConfig8130(client, { account: target, actorId, accountConfiguration: accountConfig }),
    getPolicy8130(client, { account: target, actorId, accountConfiguration: accountConfig }),
  ]);
  const kind = auth.toLowerCase() === "0x0000000000000000000000000000000000000001" ? "k1 / ecrecover (signs)"
    : auth.toLowerCase() === "0xbe114b191a3ac7519670cac0c5e74aac1d819a13" ? "trustedExecutor (proves by being msg.sender)"
    : auth;
  console.log(`\nactorId ${actorId}`);
  console.log(`  address embedded : ${slice(actorId, 0, 20)}   <- actorId = the ACTOR's own address, left-aligned`);
  console.log(`  authenticator    : ${cfg.authenticator}  (${kind})`);
  console.log(`  scope            : 0x${cfg.scope.toString(16).padStart(2, "0")} = 0b${cfg.scope.toString(2).padStart(8, "0")}` +
    ` [sender=${!!(cfg.scope & 1)} policy=${!!(cfg.scope & 2)} nonce=${!!(cfg.scope & 4)} selfPayer=${!!(cfg.scope & 8)} sponsorPayer=${!!(cfg.scope & 16)}]`);
  console.log(`  expiry           : ${cfg.expiry}${cfg.expiry ? " (" + new Date(Number(cfg.expiry) * 1000).toISOString() + ")" : " (never)"}`);
  console.log(`  hasPolicy        : ${cfg.hasPolicy}`);
  if (cfg.hasPolicy) {
    console.log(`  policy.manager   : ${pol.target}`);
    console.log(`  policy.commitment: ${pol.commitment}`);
  }
  console.log(`  raw actorData    : ${size(actorData)} B  ${actorData}`);
  console.log(`    -> unpacked: authenticator=${auth} scope=0x${scope.toString(16).padStart(2, "0")} expiry=${expiry} policyAttached=${hasPolicy}`);
  console.log(`  authorized in block ${block}`);
}

console.log("\n--- what is NOT retrievable ---");
console.log("* no function lists actors — this dump only works by replaying events");
console.log("* so 'who controls this account?' is NOT answerable from state alone");
console.log("* the POLICY RULES are not on chain anywhere; the account stores only their 32-byte hash");
console.log("* spend usage lives on the SessionPolicy contract keyed by commitment, not here");
