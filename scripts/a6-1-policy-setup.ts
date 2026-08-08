// A6.1 Inc 4 — authorize a real policy actor and read the wire format back.
//
// Setup requires ZERO deployment: PolicyManager + SessionPolicy are already on
// chain. Authorizing a session key is ONE signed account change carrying TWO
// actors:
//   1. the manager as a TRUSTED EXECUTOR (scope SENDER, no policy) — the account
//      accepts its `executeBatch` by matching msg.sender, not a signature;
//   2. the session key (scope POLICY|NONCE + policy) — 52 B of policyData.
// Then read back getActorConfig / getPolicy and confirm the stored commitment
// equals the one we computed offline.
import { parseEther, size, concat, type Hex } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import {
  actorScope, authorizeActor, key, defineSessionPolicy, encodeSessionPolicyConfig,
  sendCalls8130, waitForTransactionReceipt8130, getActorConfig8130, getPolicy8130,
  isActor8130, trustedExecutorAuthenticator, ecrecoverAuthenticator,
} from "viem/experimental/eip8130";
import { client, vibenet, USDV } from "../lib/chain.ts";
import { accountConfig, createSmartAccount, deployment, sequence } from "../lib/aa.ts";

const manager = deployment.policies.manager;
const sessionPolicy = deployment.policies.sessionPolicy;
const TRANSFER = "0xa9059cbb" as Hex;
const RECIPIENT = "0x000000000000000000000000000000000000bEEF";
const VALID_UNTIL = BigInt(Math.floor(Date.now() / 1000) + 7 * 86_400); // +7d

// The trustedExecutor authenticator is a fork CONSTANT, not in /contracts — check it.
const teCode = await client.getCode({ address: trustedExecutorAuthenticator });
console.log("trustedExecutorAuthenticator:", trustedExecutorAuthenticator);
console.log("  code:", teCode && teCode !== "0x" ? `${size(teCode)} bytes` : "EMPTY (!)");
console.log("ecrecoverAuthenticator      :", ecrecoverAuthenticator);
console.log("manager: ", manager);
console.log("sessionPolicy: ", sessionPolicy);


// 1) An account with an admin owner.
const owner = privateKeyToAccount(generatePrivateKey());
const { account } = await createSmartAccount(owner, { min: parseEther("0.05") });
console.log("\naccount :", account.address);
console.log("owner   :", owner.address, "(admin, scope 0x00)");

// 2) The policy: <=100 USDV/week, only transfer() on USDV, only to RECIPIENT.
const policyConfig = encodeSessionPolicyConfig({
  tokenLimits: [{ token: USDV, limit: 100_000_000n, period: 604_800n }],
  callScopes: [{ target: USDV, selectorRules: [{ selector: TRANSFER, recipients: [RECIPIENT] }] }],
});
const session = defineSessionPolicy({
  account: account.address, policy: sessionPolicy, manager, policyConfig, validUntil: VALID_UNTIL,
});
const sessionSigner = privateKeyToAccount(generatePrivateKey());
console.log("session key:", sessionSigner.address);
console.log("commitment :", session.commitment, `(computed offline from ${size(policyConfig)} B of rules)`);
console.log("session: ", session);

// 3) ONE signed change, TWO actors.
const { local } = await sequence(account.address);
const change = await account.change(
  [
    authorizeActor(key.trustedExecutor(manager), { scope: actorScope.sender }),
    authorizeActor(key.k1(sessionSigner.address), {
      // selfPayer is REQUIRED for the key to send a self-paid tx: it means "this
      // actor may make the ACCOUNT pay its gas". Without it the key can only ever
      // move when a payer sponsors it (policy|nonce = sponsored-only key).
      scope: actorScope.policy | actorScope.nonce | actorScope.selfPayer,
      expiry: VALID_UNTIL,
      policy: session.actorPolicy,
    }),
  ],
  { chainId: vibenet.id, sequence: Number(local) },
);
console.log("\nauthorizing (sequence", Number(local) + ") ...");
const hash = await sendCalls8130(client, { account, accountChanges: [change], calls: [], nonceKey: 0n, gas: 600_000n });
const receipt = await waitForTransactionReceipt8130(client, { hash });
console.log("  status:", receipt.status, "gasUsed:", receipt.gasUsed, "hash:", hash);
// 4) Read the wire format back.
await new Promise((r) => setTimeout(r, 3000));
const sessionActorId = key.k1(sessionSigner.address).actorId;
const managerActorId = key.trustedExecutor(manager).actorId;
// The FULL actor payload as the account now stores it, in one object.
const dumpActor = async (label: string, actorId: Hex) => {
  const [bound, config, policy] = await Promise.all([
    isActor8130(client, { account: account.address, actorId, accountConfiguration: accountConfig }),
    getActorConfig8130(client, { account: account.address, actorId, accountConfiguration: accountConfig }),
    getPolicy8130(client, { account: account.address, actorId, accountConfiguration: accountConfig }),
  ]);
  const actor = {
    label, actorId, bound,
    config: { ...config, scopeHex: `0x${config.scope.toString(16).padStart(2, "0")}`, scopeBits: `0b${config.scope.toString(2).padStart(8, "0")}` },
    policy: { manager: policy.target, commitment: policy.commitment },
    policyDataOnWire: policy.target === "0x0000000000000000000000000000000000000000" ? null : concat([policy.target, policy.commitment]),
  };
  console.log(`\n actor payload post change — ${label}:`);
  console.log(JSON.stringify(actor, (k, v) => (typeof v === "bigint" ? String(v) : v), 2));
};
await dumpActor("session key", sessionActorId);
await dumpActor("manager (trusted executor)", managerActorId);

const [sessionBound, managerBound] = await Promise.all([
  isActor8130(client, { account: account.address, actorId: sessionActorId, accountConfiguration: accountConfig }),
  isActor8130(client, { account: account.address, actorId: managerActorId, accountConfiguration: accountConfig }),
]);
const cfg = await getActorConfig8130(client, { account: account.address, actorId: sessionActorId, accountConfiguration: accountConfig });
const pol = await getPolicy8130(client, { account: account.address, actorId: sessionActorId, accountConfiguration: accountConfig });
const mgrCfg = await getActorConfig8130(client, { account: account.address, actorId: managerActorId, accountConfiguration: accountConfig });

console.log("\n--- session key actor ---");
console.log("isActor        :", sessionBound);
console.log("authenticator  :", cfg.authenticator, "(ecrecover sentinel)");
console.log("scope          :", `0x${cfg.scope.toString(16).padStart(2, "0")}`,
  `(policy=${!!(cfg.scope & actorScope.policy)} nonce=${!!(cfg.scope & actorScope.nonce)} sender=${!!(cfg.scope & actorScope.sender)})`);
console.log("expiry         :", cfg.expiry, new Date(Number(cfg.expiry) * 1000).toISOString());
console.log("hasPolicy      :", cfg.hasPolicy);
console.log("policy.target  :", pol.target, "(the MANAGER — where calls are forced)");
console.log("policy.commit  :", pol.commitment);
console.log("MATCHES offline:", pol.commitment.toLowerCase() === session.commitment.toLowerCase());
console.log("stored policyData =", size(concat([pol.target, pol.commitment])), "bytes (manager 20 || commitment 32)");
console.log("  -> the", size(policyConfig), "B rule set is NOT stored; only its 32-byte hash is.");

console.log("\n--- manager actor (trusted executor) ---");
console.log("isActor        :", managerBound);
console.log("authenticator  :", mgrCfg.authenticator);
console.log("scope          :", `0x${mgrCfg.scope.toString(16).padStart(2, "0")}`,
  `(sender=${!!(mgrCfg.scope & actorScope.sender)} policy=${!!(mgrCfg.scope & actorScope.policy)})`);
console.log("hasPolicy      :", mgrCfg.hasPolicy, "(none — it is the enforcer, not the enforced)");

console.log("\nsession key private key (for A6.2):", sessionSigner.address);
