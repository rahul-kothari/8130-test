/** A6.3 — Create a custom authenticator contract and try to use that for recovery
 * 
 * IE two keys - normal (which you end up losing/compromised), second (zkemail that you use for recovery)
 * For now this script uses a dummy custom K1 authenticator as opposed to zkemail for ease of use. 
 * 
 * 0x79 only allows cannonical authenticators but you can create, use custom authenticator (like zkemail)
 * by sending your own custom evm tx to KeyStore.sol.applySignedActorChanges()
 *
 * Two questions, both measured:
 *   Q1  does adding the guardian make an ORDINARY tx more expensive?  (steps 3,5)
 *   Q2  what does recovery cost?                                       (step 7)
 * 
 * What the script does
 * 1. Deploy authenticator contract - just a ECDSA_K1 - checks if key sig is from key that is stored ('guardian')
 * 2. Create an account, create an EIP-8130 account with the K1 admin.
 * 3. For benchmarking, just check gas costs with a straight typical EIP-8130.
 * 4. To the EIP-8130, add the guardian account as another admin.
 * 5. Do some random transactions for gas benchmarking — check if adding a key adds to the gas costs.
 * 6. Check if the guardian can do typical 0x79 transactions. This should fail, because its authenticator is a custom auth.
 * 7. Attempt to recover the account because the admin key is lost. Send an EVM transaction to keystore/account configuration that applies a signed actor change — called with the account address, the chain ID, the actor changes (revoking the initial admin key and adding a new one), and the auth signature, which could be ZK or blob, but here an ECDSA sig.
 * 8. Ensure that you can spend with the new key.
 * 9. Attack vector.
 * 10. Gas benchmarking of how much the key recovery costed.

 * Here the "guardian" is our own `contracts/src/GuardianAuthenticator.sol`, which
 * ecrecovers a guardian key. Swapping `ecrecover` for a Groth16/Noir zkEmail
 * verify is a drop-in — same interface, same digest — so the gas delta is the
 * verifier and nothing else.
 */
import { readFileSync } from "node:fs";
import {
  createWalletClient, http, parseEther, formatEther, concatHex, type Hex, type Address,
} from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import {
  key, authorizeActor, revokeActor, scopeUnrestricted, accountConfigurationAbi,
  hashActorChanges8130, encodeApplySignedActorChangesData,
  sendCalls8130, waitForTransactionReceipt8130, to8130Account, canonicalAuthenticators,
  type AaActorChange,
} from "viem/experimental/eip8130";
import { client, vibenet } from "../lib/chain.ts";
import { accountConfig, createSmartAccount, sequence, actorInfo, fund, sleep } from "../lib/aa.ts";

const BURN = "0x000000000000000000000000000000000000dEaD" as Address;
const err = (e: unknown) => (e as any).details || (e as any).shortMessage || (e as Error).message.split("\n")[0];
const authed = async (a: Address, id: Hex) => (await actorInfo(a, id)).authorized;
const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? String(x) : x));


const gas = (g: unknown) => BigInt(g as string | bigint);
/** A deploy receipt can say `success` while `eth_call` still sees `0x` at the
 * address — Vibenet's reads lag the receipt. Poll before touching the contract. */
const awaitCode = async (a: Address) => {
  for (let i = 0; i < 12; i++) {
    const code = await client.getCode({ address: a });
    if (code && code !== "0x") return code;
    await sleep(1500);
  }
  throw new Error(`no code at ${a} after 18s — deploy never became readable`);
};
/** Wait for a config change to become readable (Vibenet reads lag the receipt). */
const settle = async (a: Address, id: Hex, want: boolean) => {
  for (let i = 0; i < 10 && (await authed(a, id)) !== want; i++) await sleep(1500);
};

const artifact = JSON.parse(
  readFileSync(`${import.meta.dirname}/../contracts/out/GuardianAuthenticator.sol/GuardianAuthenticator.json`, "utf8"),
);

console.log("AccountConfiguration:", accountConfig);
console.log("canonical authenticators (the ONLY ones the 0x79 path accepts):", json(canonicalAuthenticators));

// ---- STEP 1: deploy our own authenticator ------------------------------------
// The relayer is an random EOA with some ETH.  It holds NO key on the account and is never an
// actor. It deploys the verifier and later pays for the recovery tx.
console.log("\n=== STEP 1 — deploy GuardianAuthenticator (our own contract) ===");
const relayer = privateKeyToAccount(generatePrivateKey());
// what could we zkemail but here the recovery key 
const guardian = privateKeyToAccount(generatePrivateKey());
console.log("  relayer  :", relayer.address, "(no actor, no account key)");
console.log("  funded   :", formatEther(await fund(relayer.address, { min: parseEther("0.03") })), "ETH");
console.log("  guardian :", guardian.address, "(recovery key — lives in the CONTRACT, not the canonical table)");

const wallet = createWalletClient({ account: relayer, chain: vibenet, transport: http() });
const deployed = await client.waitForTransactionReceipt({
  hash: await wallet.deployContract({
    abi: artifact.abi, bytecode: artifact.bytecode.object as Hex, args: [guardian.address],
  }),
});
const AUTH = deployed.contractAddress as Address;
console.log("  deployed :", AUTH, `| status ${deployed.status} gasUsed ${deployed.gasUsed}`);
console.log("  code     :", ((await awaitCode(AUTH)).length - 2) / 2, "bytes (readable)");

// The contract decides which actorId it vouches for. Read it back rather than
// re-deriving it in TS — the on-chain value is the one that matters.
const guardianActorId = await client.readContract({ address: AUTH, abi: artifact.abi, functionName: "actorId" }) as Hex;
console.log("  vouches for actorId:", guardianActorId);

// ---- STEP 2: an account with a single k1 admin --------------------------------
console.log("\n=== STEP 2 — fresh CREATE2 account, admin = A ===");
const adminA = privateKeyToAccount(generatePrivateKey());
const { account, funded, receipt: created } = await createSmartAccount(adminA, { min: parseEther("0.05") });
const idA = key.k1(adminA.address).actorId;
console.log("  account :", account.address);
console.log("  admin A :", adminA.address, "| actorId", idA);
console.log("  funded  :", formatEther(funded), `ETH | create status ${created.status}`);

/** Identical 1-wei spend, signed by admin A on the sequenced channel. Returns gasUsed. */
async function spend(label: string) {
  const h = await sendCalls8130(client, { account, calls: [{ to: BURN, value: 1n }], nonceKey: 0n, gas: 300_000n });
  const r = await waitForTransactionReceipt8130(client, { hash: h });
  console.log(`  ${label}: status ${r.status} gasUsed ${gas(r.gasUsed)}  tx ${h}`);
  await sleep(1500);
  return gas(r.gasUsed);
}

// ---- STEP 3: baseline cost of an ordinary tx, 1 actor ------------------------
// Twice, to prove the channel is warm and the number is stable — the first use of
// a sequenced nonce key costs more than later ones (22.1k vs 5k), so a single
// sample would not be comparable.
console.log("\n=== STEP 3 — Q1 baseline: ordinary tx with 1 actor (admin A only) ===");
const gasBefore1 = await spend("spend #1");
const gasBefore2 = await spend("spend #2");

// ---- STEP 4: register the guardian ------------------------------------------
// Scope 0x00 (admin). EIP-8130 has no SCOPE_CONFIG bit — config rights ride on
// admin scope (or SENDER-without-POLICY). Admin sounds alarming, but STEP 6 shows
// a non-canonical authenticator cannot originate a transaction, so this guardian
// is config-only: it can rotate keys, it cannot spend.
console.log("\n=== STEP 4 — admin A authorizes the guardian actor (path 1, 0x79) ===");
const { local: seq4 } = await sequence(account.address);
const change4 = await account.change(
  [authorizeActor({ actorId: guardianActorId, authenticator: AUTH }, { scope: scopeUnrestricted })],
  { chainId: vibenet.id, sequence: Number(seq4) },
);
const h4 = await sendCalls8130(client, { account, accountChanges: [change4], calls: [], nonceKey: 0n, gas: 500_000n });
const r4 = await waitForTransactionReceipt8130(client, { hash: h4 });
console.log(`  tx ${h4}\n  status ${r4.status} gasUsed ${gas(r4.gasUsed)}  <- one-off cost of ADDING the guardian`);
await settle(account.address, guardianActorId, true);
console.log("  guardian actor on-chain:", json((await actorInfo(account.address, guardianActorId)).config));
console.log("  ^ bound to OUR contract. A non-canonical authenticator IS storable.");

// ---- STEP 5: same ordinary tx, now with 2 actors ----------------------------
console.log("\n=== STEP 5 — Q1 after: the SAME ordinary tx, now with 2 actors ===");
const gasAfter = await spend("spend #3");

// ---- STEP 6: can the guardian spend? ----------------------------------------
console.log("\n=== STEP 6 — can the guardian ORIGINATE a 0x79 tx? (expect: no) ===");
const guardianAsSender = to8130Account({
  signer: guardian, address: account.address, authenticator: AUTH,
  actorId: guardianActorId, accountConfigAddress: accountConfig,
});
try {
  const h = await sendCalls8130(client, {
    account: guardianAsSender, calls: [{ to: BURN, value: 1n }], nonceKey: 0n, gas: 300_000n,
  });
  const r = await waitForTransactionReceipt8130(client, { hash: h });
  console.log(`  MINED status ${r.status} — guardian CAN spend. Admin scope is dangerous here.`);
} catch (e) {
  console.log(`  REJECTED: ${err(e)}`);
  console.log("  ^ config-only guardian: admin scope, but no tx-origination. That is the safety property.");
}

// ---- STEP 7: admin A is lost. Recover. --------------------------------------
console.log("\n=== STEP 7 — Q2: admin A is LOST. Guardian recovers to a new admin C ===");
const adminC = privateKeyToAccount(generatePrivateKey());
const idC = key.k1(adminC.address).actorId;
const recovery: AaActorChange[] = [
  authorizeActor(key.k1(adminC.address), { scope: scopeUnrestricted }),
  revokeActor(key.k1(adminA.address)),
];
const { local: seq7 } = await sequence(account.address);

// The guardian signs the change set, so we need its digest to sign over.
// AccountConfiguration recomputes the same digest itself and passes it to
// `authenticate` as `hash` — we never send it.
const sig = await guardian.sign({
  hash: hashActorChanges8130({
    account: account.address, chainId: vibenet.id, sequence: Number(seq7), actorChanges: recovery,
  }),
});
const auth = concatHex([AUTH, sig]);
console.log("  new admin C :", adminC.address, "| actorId", idC);
console.log("  sequence    :", Number(seq7));
console.log("  guardian sig:", sig, `(${(sig.length - 2) / 2} bytes)`);
console.log("  auth blob   : 20-byte authenticator || sig =", auth);

//  now sending the actual evm tx:
const callData = encodeApplySignedActorChangesData({
  account: account.address, chainId: vibenet.id, actorChanges: recovery, auth,
});
console.log(`  relayer -> AccountConfiguration.applySignedActorChanges(), calldata ${(callData.length - 2) / 2} bytes`);
let gasGuardian = 0n;
try {
  const h = await wallet.sendTransaction({ to: accountConfig, data: callData, gas: 600_000n });
  const r = await client.waitForTransactionReceipt({ hash: h });
  gasGuardian = r.gasUsed;
  console.log(`  tx ${h}\n  type ${r.type} status ${r.status} gasUsed ${r.gasUsed}`);
} catch (e) {
  console.log(`  REJECTED: ${err(e)}`);
}
await settle(account.address, idC, true);
console.log("  admin C authorized :", await authed(account.address, idC), "(expect true)");
console.log("  admin A authorized :", await authed(account.address, idA), "(expect false — the lost key is out)");
console.log("  guardian still on  :", await authed(account.address, guardianActorId));

// ---- STEP 8: does C actually control the account? ---------------------------
console.log("\n=== STEP 8 — proof of control: C sends a real 0x79 tx from the account ===");
const acctC = to8130Account({
  signer: adminC, address: account.address,
  authenticator: canonicalAuthenticators.k1, accountConfigAddress: accountConfig,
});
// Only ONE thing differs between this and STEP 6: the authenticator behind the
// signing actor. Same admin scope (0), same nonceKey, same 1-wei call. So if this
// mines and STEP 6 was refused, the authenticator is the variable.
const burnBefore = await client.getBalance({ address: BURN });
try {
  const h = await sendCalls8130(client, { account: acctC, calls: [{ to: BURN, value: 1n }], nonceKey: 0n, gas: 300_000n });
  const r = await waitForTransactionReceipt8130(client, { hash: h });
  console.log(`  tx ${h}\n  status ${r.status} gasUsed ${gas(r.gasUsed)}`);
  // Vibenet balance reads lag the receipt; poll rather than print a stale number.
  let burnAfter = burnBefore;
  for (let i = 0; i < 8 && burnAfter === burnBefore; i++) {
    await sleep(1500);
    burnAfter = await client.getBalance({ address: BURN });
  }
  console.log(`  burn balance ${burnBefore} -> ${burnAfter}`,
    burnAfter > burnBefore ? "(1 wei moved — C really spends from the account)" : "(read still lagging; status 0x1 is the proof)");
} catch (e) {
  console.log(`  REJECTED: ${err(e)}`);
}

// ---- STEP 9: can a DIFFERENT contract claim the same actorId? ---------------
// Deploy a second authenticator with the same guardian, so it returns the same
// actorId from a different address. If AccountConfiguration honours it, anyone
// could deploy a contract that claims your actorId and take the account.
console.log("\n=== STEP 9 — impersonation: second authenticator, same actorId (free view) ===");
const deploy2 = await client.waitForTransactionReceipt({
  hash: await wallet.deployContract({ abi: artifact.abi, bytecode: artifact.bytecode.object as Hex, args: [guardian.address] }),
});
const IMPOSTOR = deploy2.contractAddress as Address;
await awaitCode(IMPOSTOR);
console.log("  impostor :", IMPOSTOR, "| vouches for the SAME actorId", guardianActorId);
console.log("  account's guardian is bound to:", AUTH);
const probe: AaActorChange[] = [
  authorizeActor(key.k1(privateKeyToAccount(generatePrivateKey()).address), { scope: scopeUnrestricted }),
];
const { local: seq9 } = await sequence(account.address);
const digest9 = hashActorChanges8130({ account: account.address, chainId: vibenet.id, sequence: Number(seq9), actorChanges: probe });
const sig9 = await guardian.sign({ hash: digest9 });
for (const [label, addr] of [["bound   (A)", AUTH], ["impostor(B)", IMPOSTOR]] as const) {
  const out = await client.readContract({
    address: accountConfig, abi: accountConfigurationAbi, functionName: "authenticateActor",
    args: [account.address, digest9, concatHex([addr, sig9])],
  }).then(json).catch((e) => `REVERTED: ${err(e)}`);
  console.log(`  authenticateActor via ${label} ${addr} -> ${out}`);
}
console.log("  ^ if B is ACCEPTED, the actorId->authenticator binding is not enforced (critical).");

console.log("\n=== GAS (all decimal) ===");
console.log(`  Q1 ordinary tx, 1 actor      : ${gasBefore1} then ${gasBefore2}`);
console.log(`  Q1 ordinary tx, 2 actors     : ${gasAfter}`);
console.log(`  Q1 delta from adding the key : ${gasAfter - gasBefore2}`);
console.log(`  Q1 one-off cost to ADD it    : ${gas(r4.gasUsed)}`);
console.log(`  Q2 recovery via our verifier : ${gasGuardian}`);
console.log("\n  A Groth16/Noir zkEmail verify replaces the ecrecover INSIDE our contract,");
console.log("  so expect Q2 + the pairing check + a much larger proof calldata.");
