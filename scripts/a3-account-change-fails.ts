// A3 (cont.) — the REVERSE of Part 2: what happens to the CALLS when the
// ACCOUNT CHANGE fails? Each tx carries BOTH a deliberately-failing account
// change AND a 2-call ETH batch that WOULD succeed on its own. Per case we record:
//   • change outcome : THREW AT SEND (tx never mined) | MINED
//   • receipt.status + phaseStatuses (when mined)
//   • did the batch run? (both recipients funded)
//   • did the change apply? (read on-chain)
//
// Cases (all config changes; a FRESH account each so an unexpected apply can't
// contaminate the next):
//   1. authorizeActor(new) with a STALE sequence
//   2. authorizeActor(new) signed by a NON-admin key (valid sequence)
//   3. self-revoke the acting admin actor
//   4. revokeActor on a NONEXISTENT actor
// Hypothesis: (1) mined+skipped -> calls run; (3) throw@send -> calls don't run;
// (2)/(4) unknown — that's the point.

import { parseEther, type Hex } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import {
  authorizeActor, revokeActor, key, scopeUnrestricted,
  to8130Account, canonicalAuthenticators,
  sendCalls8130, waitForTransactionReceipt8130, isActor8130,
} from "viem/experimental/eip8130";
import { client, vibenet } from "../lib/chain.ts";
import { createSmartAccount, accountConfig, sequence, eth, sleep } from "../lib/aa.ts";

const errMsg = (e: unknown) =>
  (e as any)?.details || (e as any)?.shortMessage || (e as Error)?.message?.split("\n")[0] || String(e);

// Send [change] + a 2-call ETH batch (both would succeed alone); report what happened.
async function attempt(account: any, change: any) {
  const R1 = privateKeyToAccount(generatePrivateKey()).address;
  const R2 = privateKeyToAccount(generatePrivateKey()).address;
  let outcome = "", status = "-", phases = "-", b1 = 0n, b2 = 0n;
  try {
    const hash = await sendCalls8130(client, {
      account,
      accountChanges: [change],
      calls: [
        { to: R1, value: parseEther("0.0001") },
        { to: R2, value: parseEther("0.0001") },
      ],
      nonceKey: 0n,
      gas: 1_000_000n,
    });
    const r = await waitForTransactionReceipt8130(client, { hash });
    outcome = `MINED ${hash}`;
    status = String(r.status);
    phases = JSON.stringify(r.eip8130.phaseStatuses);
    for (let i = 0; i < 6 && b1 === 0n; i++) { b1 = await client.getBalance({ address: R1 }); if (b1 === 0n) await sleep(1500); }
    b2 = await client.getBalance({ address: R2 });
  } catch (e) {
    outcome = `THREW AT SEND: ${errMsg(e)}`;
  }
  return { outcome, status, phases, callsRan: b1 > 0n && b2 > 0n, b1, b2 };
}

function report(n: number, title: string, res: Awaited<ReturnType<typeof attempt>>, changeState: string) {
  console.log(`\n=== Case ${n}: ${title} ===`);
  console.log("  change tx     :", res.outcome);
  console.log("  receipt.status:", res.status, "| phaseStatuses:", res.phases);
  console.log("  batch ran?    :", res.callsRan, `(R1 ${eth(res.b1)}, R2 ${eth(res.b2)})`);
  console.log("  change applied:", changeState);
}

console.log("=== A3 (cont.): account-change FAILS + a batch call in the SAME tx ===");

// Case 1 — authorizeActor with a STALE sequence.
{
  const signer = privateKeyToAccount(generatePrivateKey());
  const { account } = await createSmartAccount(signer);
  const target = privateKeyToAccount(generatePrivateKey()).address;
  const { local } = await sequence(account.address);
  const staleSeq = Math.max(0, Number(local) - 1);
  const change = await account.change(
    [authorizeActor(key.k1(target), { scope: scopeUnrestricted })],
    { chainId: vibenet.id, sequence: staleSeq },
  );
  const res = await attempt(account, change);
  const applied = await isActor8130(client, { account: account.address, actorId: key.k1(target).actorId, accountConfiguration: accountConfig }).catch(() => "err");
  report(1, `authorizeActor(new) with STALE sequence ${staleSeq} (live ${Number(local)})`, res, `new actor authorized = ${applied} (expect false)`);
}

// Case 2 — authorizeActor signed by a NON-admin key (valid sequence).
{
  const signer = privateKeyToAccount(generatePrivateKey());
  const { account } = await createSmartAccount(signer);
  const target = privateKeyToAccount(generatePrivateKey()).address;
  const rogue = to8130Account({ signer: privateKeyToAccount(generatePrivateKey()), address: account.address, authenticator: canonicalAuthenticators.k1, accountConfigAddress: accountConfig });
  const { local } = await sequence(account.address);
  const change = await rogue.change(
    [authorizeActor(key.k1(target), { scope: scopeUnrestricted })],
    { chainId: vibenet.id, sequence: Number(local) },
  );
  const res = await attempt(account, change); // sent by the REAL admin; the change's auth = rogue
  const applied = await isActor8130(client, { account: account.address, actorId: key.k1(target).actorId, accountConfiguration: accountConfig }).catch(() => "err");
  report(2, "authorizeActor(new) signed by a NON-admin key (valid sequence)", res, `new actor authorized = ${applied} (expect false)`);
}

// Case 3 — self-revoke the acting admin actor.
{
  const signer = privateKeyToAccount(generatePrivateKey());
  const { account } = await createSmartAccount(signer);
  const { local } = await sequence(account.address);
  const change = await account.change(
    [revokeActor(key.k1(signer.address))],
    { chainId: vibenet.id, sequence: Number(local) },
  );
  const res = await attempt(account, change);
  const stillAdmin = await isActor8130(client, { account: account.address, actorId: key.k1(signer.address).actorId, accountConfiguration: accountConfig }).catch(() => "err");
  report(3, "self-revoke the acting admin actor", res, `admin still authorized = ${stillAdmin} (expect true)`);
}

// Case 4 — revokeActor on a NONEXISTENT actor.
{
  const signer = privateKeyToAccount(generatePrivateKey());
  const { account } = await createSmartAccount(signer);
  const ghost = privateKeyToAccount(generatePrivateKey()).address;
  const { local } = await sequence(account.address);
  const change = await account.change(
    [revokeActor(key.k1(ghost))],
    { chainId: vibenet.id, sequence: Number(local) },
  );
  const res = await attempt(account, change);
  report(4, "revokeActor on a NONEXISTENT actor", res, "(n/a — ghost was never an actor)");
}

// Case 5 — VALID but REDUNDANT: re-authorize the actor that is ALREADY the admin
// (valid sequence, no state change). Tests whether ANY "silent no-op" exists on
// this fork — i.e. does a change mine with status 0x1 while changing nothing?
{
  const signer = privateKeyToAccount(generatePrivateKey());
  const { account } = await createSmartAccount(signer);
  const { local } = await sequence(account.address);
  const change = await account.change(
    [authorizeActor(key.k1(signer.address), { scope: scopeUnrestricted })], // already the admin
    { chainId: vibenet.id, sequence: Number(local) },
  );
  const res = await attempt(account, change);
  const stillAdmin = await isActor8130(client, { account: account.address, actorId: key.k1(signer.address).actorId, accountConfiguration: accountConfig }).catch(() => "err");
  report(5, "VALID-but-REDUNDANT: re-authorize the existing admin", res, `admin authorized = ${stillAdmin}`);
}
