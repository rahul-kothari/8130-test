---
name: build-with-viem-eip8130
description: >-
  Build apps on native account abstraction (EIP-8130) and payer sponsorship
  (ERC-8168) using the viem experimental module. Use when writing code that
  creates or operates 8130 smart accounts, authorizes session-key actors or
  policies, sends batched calls, rotates owners, sponsors gas with a payer, or
  wires a frontend/script against the Vibenet devnet or Base Sepolia.
---

# Build with viem — EIP-8130 (native account abstraction)

EIP-8130 puts account abstraction **in the protocol**. Accounts are portable
across EVM chains, support multiple signer types (secp256k1, P-256, WebAuthn),
key rotation without changing address, scoped session-key actors, on-chain
policies, and native ERC-8168 gas sponsorship. Tooling lives in
`viem/experimental/eip8130` (payer: `viem/experimental/eip8168`).

## Where the code lives

- **Spec:** https://eip.tools/eip/8130 · payer: https://eip.tools/eip/8168
- **viem fork/branch:** `github.com/chunter-cb/viem`, branch `feat/eip-8130`
  (module: `src/experimental/eip8130`, payer: `src/experimental/eip8168`). Not
  yet in npm `viem` — install the fork branch.
- **RPC endpoints (Vibenet), chain id `84538453`:**
  - Public execution RPC — `https://rpc.vibes.base.org`. This **is** 8130-capable
    (`AA_TX_TYPE` / `0x79`); use for reads, estimates, and broadcasts from
    Node/scripts.
  - Browser proxy — `https://vibes.base.org/api/vibenet/account/rpc`. Same
    upstream chain, same-origin Next.js proxy for browser `eth_*` (CORS). Prefer
    this from the browser; from Node either URL works.
  - Hosted payer — `https://vibes.base.org/api/vibenet/account/payer`.
  - Faucet — `POST https://vibes.base.org/api/vibenet/faucet/drip` with
    `{ "address": "0x…" }`.
- **Base Sepolia** — `https://sepolia.base.org`, chain id `84532`.

```bash
bun add "viem@github:chunter-cb/viem#feat/eip-8130"
```

```ts
import { privateKeyToAccount } from "viem/accounts";
import { newSmartAccount8130, sendCalls8130 } from "viem/experimental/eip8130";
import { createPayerClient, sendSponsoredCalls } from "viem/experimental/eip8168";
```

## Signer vs actor identity (do not mix these up)

| Helper | Input | Returns | Use for |
| --- | --- | --- | --- |
| `privateKeyToAccount(pk)` / `toP256Signer` / `toWebAuthnSigner` | private key / credential | a **signer** (`signTransaction`) | `newSmartAccount8130({ signer })` |
| `key.k1(address)` / `key.p256(pubKey)` / `key.webAuthn(pubKey)` | address or public key | an **actor identity** (`{ actorId, authenticator }`) | `initialActors` / `authorizeActor` / `revokeActor` |

Passing a private key to `key.k1(...)` is wrong — it builds an actor id via
`pad(address)`, not a signer, and fails with an opaque `pad()` TypeError.
`newSmartAccount8130` derives `key.k1(signer.address)` for the primary actor
internally; you only call `key.*` yourself to authorize extra actors.

## Core concepts

- **Account** — viem-style object with `.address` (CREATE2-derived),
  `.create()` / `.createChange`, `.change(...)`, and `signTransaction`. Create
  via `newSmartAccount8130` / `to8130Account` / `toEoa8130Account`.
- **Signer** — produces `sender_auth`. K1: `privateKeyToAccount(pk)`. P-256 /
  WebAuthn: `toP256Signer` / `toWebAuthnSigner`.
- **Actor** — on-chain identity (`{ actorId, authenticator }`) from `key.*`,
  with a **scope** bitfield and optional **policy**.
- **Scope** (`actorScope`) — `scopeUnrestricted` (0x00) is admin. Bits: `sender`
  `policy` `nonce` `selfPayer` `sponsorPayer`. A policy-bearing actor must be
  restricted (non-zero scope), or `authorizeActor` throws.
- **Nonce mode** — admin (`0x00`) or an actor with the `nonce` bit may use
  **ordered** (sequenced, expiry-free) or nonce-free (expiring) nonces; sends
  default to ordered. Only a restricted actor **without** `SCOPE_NONCE` is
  confined to nonce-free.
- **Policy** — on-chain rules (e.g. `SessionPolicy`), built with
  `defineSessionPolicy` + `encodeSessionPolicyConfig`.
- **Calls** — batch of `{ to, value?, data? }`; optional signed `metadata` via
  `dataSuffix` on send.
- **Payer (ERC-8168)** — co-signs `payer_auth` to pay gas. Client:
  `createPayerClient`.

## Create an account and send a batch

Verified live against Vibenet (self-paid path).

```ts
import { createPublicClient, http, parseEther, toHex } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import {
  newSmartAccount8130, sendCalls8130, estimateGas8130,
  waitForTransactionReceipt8130, allPhasesSucceeded,
} from "viem/experimental/eip8130";

const RPC_URL = "https://rpc.vibes.base.org";
const client = createPublicClient({
  chain: {
    id: 84538453, // Vibenet (Base Sepolia = 84532)
    name: "vibenet",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [RPC_URL] } },
  },
  transport: http(RPC_URL),
});
// Browser apps: use https://vibes.base.org/api/vibenet/account/rpc instead.

// 1) Signer = LocalAccount (NOT key.k1).
const signer = privateKeyToAccount(generatePrivateKey());
// P-256: toP256Signer({ privateKey }) · WebAuthn: toWebAuthnSigner(...)

// 2) Deterministic account — address exists before any tx. Owner is admin
//    (scope 0x00), so sends default to ORDERED (sequenced) nonces.
const account = newSmartAccount8130({ signer });

// 3) Fund, estimate, send. First tx deploys the account AND runs the batch.
await fetch("https://vibes.base.org/api/vibenet/faucet/drip", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ address: account.address }),
});

const calls = [{ to: "0x…recipient", value: parseEther("0.001") }];
const gas = await estimateGas8130(client, {
  sender: account.address,
  accountChanges: [account.createChange],
  calls: [calls],
});
const hash = await sendCalls8130(client, {
  account,
  accountChanges: [account.createChange], // omit on later txs
  calls,
  dataSuffix: toHex("invoice #4242"), // optional signed metadata
  gas: (gas * 120n) / 100n,
});

const receipt = await waitForTransactionReceipt8130(client, { hash });
if (!allPhasesSucceeded(receipt)) throw new Error("a phase reverted");
```

Vibenet is alpha — expect occasional builder lag. Floor `gas` generously.

Resolve contract addresses with `getEip8130Deployment(chainId)` (or
`canonicalEip8130Deployment`): `accountConfiguration`, `accounts.*`,
`authenticators.*`, `policies.{manager,sessionPolicy}`. Never borrow another
chain's deployment.

## Sponsor gas with a payer (ERC-8168)

Verified live: hosted payer supports **both** modes.

- `mode: "send"` (default) — payer co-signs and submits (`payer_sendTransaction`).
- `mode: "sign"` — payer co-signs only; you broadcast with `eth_sendRawTransaction`.

```ts
import { createPayerClient, sendSponsoredCalls } from "viem/experimental/eip8168";

const payer = createPayerClient({
  url: "https://vibes.base.org/api/vibenet/account/payer",
});

// Default mode:"send" — payer co-signs and broadcasts.
const { transactionHash: hash } = await sendSponsoredCalls(client, {
  account,
  payerClient: payer,
  accountChanges: [account.createChange], // optional on first tx
  calls: [{ to: account.address, value: 0n, data: "0x" }],
  gas: 2_000_000n,               // floor: payer estimates from calls only
  context: { flow: "transact" }, // budgets free grants per (sender, flow)
});
const receipt = await waitForTransactionReceipt8130(client, { hash });
```

For self-submit (custom RPC / retry control), pass `mode: "sign"` and broadcast
the returned `signedTransaction` yourself.

## Authorize a policy-gated session actor

A session key is **POLICY-scoped**, not `sender`-scoped: `SCOPE_POLICY` grants
gated initiation while every call is routed through its manager. Grant `NONCE`
too for a sequenced channel. Register the manager as a `trustedExecutor` in the
**same** change.

```ts
import {
  actorScope, authorizeActor, key,
  defineSessionPolicy, encodeSessionPolicyConfig,
  getConfigSequence8130, getEip8130Deployment,
} from "viem/experimental/eip8130";

const dep = getEip8130Deployment(client.chain.id)!;
const policyConfig = encodeSessionPolicyConfig({
  tokenLimits: [{ token: usdv, limit: 100_000_000n, period: 604_800n }], // 100 USDV / week
  callScopes: [{ target: usdv, selectorRules: [{ selector: "0xa9059cbb" }] }], // transfer only
});
const session = defineSessionPolicy({
  account: account.address,
  policy: dep.policies.sessionPolicy,
  policyConfig,
  manager: dep.policies.manager,
  validUntil: 1_900_000_000n,
});

const sessionKey = key.k1(sessionSigner.address); // actor identity, not a signer
const manager = key.trustedExecutor(dep.policies.manager);

// Read the LIVE local sequence — never hardcode it.
const { local } = await getConfigSequence8130(client, {
  account: account.address,
  accountConfiguration: dep.accountConfiguration,
});

const change = await account.change(
  [
    authorizeActor(manager, { scope: actorScope.sender }),
    authorizeActor(sessionKey, {
      scope: actorScope.policy | actorScope.nonce, // POLICY (+ NONCE); NOT sender
      expiry: 1_900_000_000n,
      policy: session.actorPolicy,
    }),
  ],
  { chainId: client.chain.id, sequence: Number(local) },
);
// Include `change` in accountChanges of a sendCalls8130 / sendSponsoredCalls
// signed by an admin actor.
```

Drive a policy-gated call with the session signer bound to the account address
(do **not** redeclare scope on this handle — `prepare` reads it from chain):

```ts
import { canonicalAuthenticators, to8130Account } from "viem/experimental/eip8130";

const sessionAccount = to8130Account({
  signer: sessionSigner,
  address: account.address,
  authenticator: canonicalAuthenticators.k1,
  accountConfigAddress: dep.accountConfiguration,
});
const executeCall = session.executeCall({
  target: usdv, value: 0n, data: transferData,
});
// send via sendCalls8130 / sendSponsoredCalls with account: sessionAccount
```

## Rotate an owner (config change)

```ts
import {
  actorScope, authorizeActor, revokeActor, key,
  getConfigSequence8130, sendCalls8130,
} from "viem/experimental/eip8130";

const { local } = await getConfigSequence8130(client, {
  account: account.address,
});
const rotate = await account.change(
  [
    authorizeActor(key.k1("0x…newOwnerAddress"), { scope: actorScope.sender }),
    revokeActor(key.k1("0x…oldOwnerAddress")),
  ],
  { chainId: client.chain.id, sequence: Number(local) },
);
await sendCalls8130(client, {
  account, accountChanges: [rotate], calls: [], gas: 200_000n,
});
```

## Verifying a config change (and why it can look "silent")

Account changes do **not** surface success the way calls do. Verify by
**reading back on-chain state**, not by the receipt:

- **`receipt.logs` is empty even on a successful authorize** — "no events" is
  NOT a failure.
- **`allPhasesSucceeded` / `phaseStatuses` only cover CALL phases**, not
  account-change application. A skipped authorize can still report
  `status: success`.
- **Reliable check:** `isActor8130`, `getActorConfig8130`, or a bumped
  `getConfigSequence8130`. Poll ~1 block (~2s) if state lags the receipt.

Sequence correctness is the usual silent-no-op cause: the digest binds
`(account, chainId, sequence)`. Always read the live counter. Session-key auth
uses the **local** channel (`chainId = chain.id`); owner changes use the
**multichain** channel (`chainId = 0`).

| Deploy path | First local sequence |
|---|---|
| `newSmartAccount8130` (`account.createChange`) | `1` (create bumps local 0→1) |
| Bare 7702 delegation (`account.delegate`) | `0` (delegation does not initialize state) |

## Reading account state (viem actions)

All take `(client, params)`:
`getActorConfig8130`, `isActor8130`, `getPolicy8130`, `getSessionSpend8130`,
`getLockStatus8130` / `isLocked8130`, `getConfigSequence8130`,
`getTransactionCount8130`, `getTransaction8130`, `getTransactionReceipt8130`,
`waitForTransactionReceipt8130`.

## Account creation modes

- `newSmartAccount8130({ signer })` — CREATE2 smart account (most common).
  `signer` must be a signing account — **not** `key.k1(...)`.
- `to8130Account({ signer, userSalt, code, initialActors, … })` — full control.
- `to8130Account({ signer, address, authenticator })` — configured actor on an
  existing/delegated account.
- `toEoa8130Account(signer)` — EOA as its own default K1 actor; EIP-7702 via
  `account.delegate(impl)`.

## Locking

`lockCall` / `initiateUnlockCall` build `applySignedLockChanges` calls; hash
with `hashLockChange8130` (`lockChangeTypehash`). `lockCall` requires
`unlockDelay >= 1`.

## Gotchas

- **`key.k1` ≠ signer.** Passing a private key (or `key.k1(...)`) as `signer`
  to `newSmartAccount8130` fails with an opaque `pad()` TypeError — use
  `privateKeyToAccount(pk)`.
- Fund `account.address` **before** a self-paid first tx (unless a payer
  sponsors it).
- Only the **first** tx includes `account.createChange`.
- Never hardcode the config sequence — always read it live.
- Session keys: authorize as `actorScope.policy | actorScope.nonce` (NOT
  `sender`), and register the policy manager as `key.trustedExecutor` in the
  same change.
- Hosted payer: default `mode: "send"` works; `mode: "sign"` for self-submit.
- Prefer **ordered (expiry-free)** sends — the default for admin and
  `SCOPE_NONCE` actors. Nonce-free (expiring) sends can intermittently fail with
  a misleading `transaction type not supported` when a short `expiry` lapses
  before validation; re-sign with a fresh expiry and retry.
- Contract addresses are bytecode-derived — mismatched solc vs
  `canonicalEip8130Deployment` causes "create address mismatch".
- Outside built-in `eip8130ChainIds`, call `register8130Chains` /
  `is8130Enabled`.

## Reference

- Guide: `/guide/getting-started`, `/guide/creating-accounts`,
  `/guide/sending-transactions`, `/guide/keys-and-scopes`,
  `/guide/session-keys`, `/guide/gas-and-payers`
- API: `src/experimental/eip8130/index.ts` on the viem fork
- Session-key + policy walkthrough:
  https://gist.github.com/chunter-cb/bf70c53a5ab6d8361ce7f4215b776114