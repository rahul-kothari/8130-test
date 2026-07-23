/** KEY ROTATION EXPERIMENTS (A2)
 * Try to strip every admin from a fresh 8130 account. Finding: impossible!
 * Cannot revoke key you are using for authorising. Key A revokes A will be rejected. 
 * 
 * Also, cannot authorise and revoke a key in the same tx, if using revoke key to sign!
 */


// A-revokes-A ✗, 
// B-revokes-A ✓, 
// B-revokes-B ✗
// A-authorise-B,revoke-A ✗
import { type Hex } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import {
  to8130Account, canonicalAuthenticators, key, authorizeActor, revokeActor, scopeUnrestricted,
  sendCalls8130, waitForTransactionReceipt8130,
} from "viem/experimental/eip8130";
import { client, vibenet } from "../lib/chain.ts";
import { accountConfig, createSmartAccount, sequence, actorInfo, sleep } from "../lib/aa.ts";

const err = (e: unknown) => (e as any).details || (e as any).shortMessage || (e as Error).message.split("\n")[0];
const authed = async (a: Hex, id: Hex) => (await actorInfo(a, id)).authorized;

// ---- fresh account, sole admin A ----
const aSigner = privateKeyToAccount(generatePrivateKey());
const { account } = await createSmartAccount(aSigner);
const aId = key.k1(aSigner.address).actorId;
console.log("account            :", account.address);
console.log("initial admin A    :", aSigner.address, "| authorized:", await authed(account.address, aId));

// Sign+send a config change with `signerAccount`; poll until it propagates. Returns outcome.
async function applyChange(signerAccount: any, changes: any[]) {
  const { local } = await sequence(account.address);
  try {
    const ch = await signerAccount.change(changes, { chainId: vibenet.id, sequence: Number(local) });
    const h = await sendCalls8130(client, { account: signerAccount, accountChanges: [ch], calls: [], nonceKey: 0n, gas: 500_000n });
    const r = await waitForTransactionReceipt8130(client, { hash: h });
    for (let i = 0; i < 8; i++) { if ((await sequence(account.address)).local > local) break; await sleep(1500); }
    return `LANDED (${r.status}) ${h}`;
  } catch (e) { return `rejected: ${err(e)}`; }
}

// ---- authorize co-admin B ----
const bSigner = privateKeyToAccount(generatePrivateKey());
const bId = key.k1(bSigner.address).actorId;
const bAcct = to8130Account({ signer: bSigner, address: account.address, authenticator: canonicalAuthenticators.k1, accountConfigAddress: accountConfig });

// ---- [0] one-shot self-revoke: A authorizes B AND revokes A in the SAME tx -> expect ✗ ----
// Adding a replacement key doesn't rescue it: the tx is signed by A and can't revoke
// the signing actor, so the whole (atomic) change is rejected. This is exactly why
// rotation must be two-step — you can't authorize-and-self-revoke in one shot.
console.log("\n[0] A authorizes B + revokes A in ONE tx (expect self-revoke ✗):", await applyChange(account, [
  authorizeActor(key.k1(bSigner.address), { scope: scopeUnrestricted }),
  revokeActor(key.k1(aSigner.address)),
]));
console.log("    admins: A =", await authed(account.address, aId), "| B =", await authed(account.address, bId), "(expect A=true, B=false — atomic reject)");

console.log("\nauthorize B        :", await applyChange(account, [authorizeActor(key.k1(bSigner.address), { scope: scopeUnrestricted })]));
console.log("admins: A =", await authed(account.address, aId), "| B =", await authed(account.address, bId));

// ---- [1] self-revoke while co-admin exists: A revokes A (B remains) ----
console.log("\n[1] A revokes A (self-revoke, B remains):", await applyChange(account, [revokeActor(key.k1(aSigner.address))]));
console.log("    admins: A =", await authed(account.address, aId), "| B =", await authed(account.address, bId));

// ensure sole admin is B before the last-admin test
if (await authed(account.address, aId)) {
  console.log("[1b] B revokes A (get to sole admin):", await applyChange(bAcct, [revokeActor(key.k1(aSigner.address))]));
  console.log("    admins: A =", await authed(account.address, aId), "| B =", await authed(account.address, bId));
}

// ---- [2] remove the LAST admin: B revokes B ----
console.log("\n[2] B revokes B (remove LAST admin -> adminless?):", await applyChange(bAcct, [revokeActor(key.k1(bSigner.address))]));
console.log("    admins: A =", await authed(account.address, aId), "| B =", await authed(account.address, bId));

// ---- [3] with (maybe) no admin, try to reconfigure via the revoked B ----
const cSigner = privateKeyToAccount(generatePrivateKey());
console.log("\n[3] add new admin C, signed by B:", await applyChange(bAcct, [authorizeActor(key.k1(cSigner.address), { scope: scopeUnrestricted })]));

// ---- verdict ----
const aFinal = await authed(account.address, aId);
const bFinal = await authed(account.address, bId);
console.log("\n--- ADMINLESS RESULT ---");
console.log("final admins: A =", aFinal, "| B =", bFinal);
console.log(
  aFinal === false && bFinal === false
    ? "=> ADMINLESS achieved — no admins remain; the account's config is frozen."
    : "=> NOT adminless — an admin survived (the protocol appears to guard against removing the last admin).",
);
