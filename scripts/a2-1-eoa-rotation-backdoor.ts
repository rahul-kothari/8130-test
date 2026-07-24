/** KEY ROTATION EXPERIMENTS (A2)
 * For an EOA upgraded to 8130, even if you revoke the EOA key, 
 * it can still perform all transactions via legacy transaction types, 
 * and it can strip 8130 entirely by removing or creating a new 7702 authorisation. 
 * 
 * It simply cannot make use of 8130 features. So the revocation is not real. 
 * This is, of course, not true for a brand-new 8130 account.
 */

// Get EOA, upgrade to 8130, add 2 new admins (k1 key and r1 key), revoke  eoa key,
// 'Attack' with eoa key:
// a.  8130 ETH transfer / contract call  - Fails
// a2. 8130 config change                  - Fails
// b.  legacy ETH transfer / contract call - Works (spends funds)
// c.  clear 7702 delegation                - Works (strips 8130 → bare EOA)


import { createWalletClient, http, parseEther, zeroAddress, type Hex } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { P256 } from "ox";
import {
  toEoa8130Account, to8130Account, canonicalAuthenticators, toP256Signer, key,
  authorizeActor, revokeActor, scopeUnrestricted,
  sendCalls8130, waitForTransactionReceipt8130, allPhasesSucceeded,
} from "viem/experimental/eip8130";
import { client, vibenet } from "../lib/chain.ts";
import { accountConfig, fund, upgradeEoaTo8130, sequence, actorInfo, isDelegated, sleep, eth } from "../lib/aa.ts";

const err = (e: unknown) => (e as any).details || (e as any).shortMessage || (e as Error).message.split("\n")[0];
const authed = async (a: Hex, id: Hex) => (await actorInfo(a, id)).authorized;

// ---- 1. Setup: fresh EOA -> fund -> upgrade to 8130 ----
const origPk = generatePrivateKey();
const origSigner = privateKeyToAccount(origPk);
const account = toEoa8130Account(origSigner);
const eoaActorId = key.k1(account.address).actorId;
console.log("subject EOA :", account.address);
console.log("funded      :", eth(await fund(account.address, { min: parseEther("0.005") })));
const up = await upgradeEoaTo8130(account);
console.log("upgrade tx  :", up.hash, "| code", isDelegated(up.code) ? "delegated ✓" : "NOT delegated ✗");
console.log("EOA actor   :", await actorInfo(account.address, eoaActorId));

// ---- 2. Rotate (two-step: EOA authorizes new admins, new admin revokes EOA) ----
const newOwner = privateKeyToAccount(generatePrivateKey());
const p256 = toP256Signer({ privateKey: P256.randomPrivateKey() });
const newOwnerActorId = key.k1(newOwner.address).actorId;
const p256ActorId = key.p256(p256.publicKey).actorId;

const { local: seqA } = await sequence(account.address);
const authorize = await account.change(
  [authorizeActor(key.k1(newOwner.address), { scope: scopeUnrestricted }), authorizeActor(key.p256(p256.publicKey), { scope: scopeUnrestricted })],
  { chainId: vibenet.id, sequence: Number(seqA) },
);
const hA = await sendCalls8130(client, { account, accountChanges: [authorize], calls: [], nonceKey: 0n, gas: 500_000n });
console.log("\nrotate A (authorize new admins):", hA, "|", (await waitForTransactionReceipt8130(client, { hash: hA })).status);

// The new admin's authorization must propagate before it can sign phase B
// (Vibenet's validation view lags the receipt ~1 block).
for (let i = 0; i < 8 && !(await authed(account.address, newOwnerActorId)); i++) await sleep(1500);

const ownerAccount = to8130Account({ signer: newOwner, address: account.address, authenticator: canonicalAuthenticators.k1, accountConfigAddress: accountConfig });
const { local: seqB } = await sequence(account.address);
const revoke = await ownerAccount.change([revokeActor(key.k1(account.address))], { chainId: vibenet.id, sequence: Number(seqB) });
const hB = await sendCalls8130(client, { account: ownerAccount, accountChanges: [revoke], calls: [], nonceKey: 0n, gas: 500_000n });
console.log("rotate B (new owner revokes EOA):", hB, "|", (await waitForTransactionReceipt8130(client, { hash: hB })).status);

await sleep(2500);
console.log("\nafter rotate: new K1 admin =", await authed(account.address, newOwnerActorId), "| P-256 =", await authed(account.address, p256ActorId), "| old EOA =", await authed(account.address, eoaActorId), "(expect true, true, false)");

// ---- 3. Attack with the REVOKED original key - do legacy ETH transfer, do 8130 changes ----
const recipient = privateKeyToAccount(generatePrivateKey()).address;
const wallet = createWalletClient({ account: origSigner, chain: vibenet, transport: http() });
const R: Record<string, string> = {};

try { const h = await sendCalls8130(client, { account, calls: [{ to: recipient, value: parseEther("0.0001") }], nonceKey: 0n, gas: 500_000n }); await waitForTransactionReceipt8130(client, { hash: h }); R.a = `LANDED ${h}`; }
catch (e) { R.a = `rejected: ${err(e)}`; }

try {
  const { local } = await sequence(account.address);
  const ch = await account.change([authorizeActor(key.k1(recipient), { scope: scopeUnrestricted })], { chainId: vibenet.id, sequence: Number(local) });
  const h = await sendCalls8130(client, { account, accountChanges: [ch], calls: [], nonceKey: 0n, gas: 500_000n });
  await waitForTransactionReceipt8130(client, { hash: h }); R.a2 = `LANDED ${h} — revoked key RECONFIGURED?!`;
} catch (e) { R.a2 = `rejected: ${err(e)}`; }

try { const h = await wallet.sendTransaction({ to: recipient, value: parseEther("0.0001") }); await client.waitForTransactionReceipt({ hash: h }); R.b = `LANDED ${h} — spent account funds`; }
catch (e) { R.b = `rejected: ${err(e)}`; }

try {
  const auth = await wallet.signAuthorization({ contractAddress: zeroAddress, executor: "self" });
  const h = await wallet.sendTransaction({ authorizationList: [auth], to: account.address, value: 0n });
  await client.waitForTransactionReceipt({ hash: h });
  let code: Hex | undefined; for (let i = 0; i < 8; i++) { code = await client.getCode({ address: account.address }); if (!code || code === "0x") break; await sleep(1500); }
  R.c = `LANDED ${h} — code now ${code ?? "0x"} ${!code || code === "0x" ? "(8130 STRIPPED)" : ""}`;
} catch (e) { R.c = `rejected: ${err(e)}`; }

console.log("\n--- ATTACK (revoked EOA key) ---");
console.log("(a)  0x79 send        :", R.a);
console.log("(a2) 0x79 config chg  :", R.a2, "  <- Q1: revoked key can't reconfigure via 8130");
console.log("(b)  legacy tx        :", R.b);
console.log("(c)  7702 clear       :", R.c);
