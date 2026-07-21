---
name: build-with-viem-eip8130
description: >-
  Build apps on native account abstraction (EIP-8130) and payer
  sponsorship (ERC-8168) using the viem experimental module. Use when writing
  code that creates smart accounts, sends batched calls, rotates owners, or
  wires a frontend/script against the Vibenet devnet.
---

# Build with viem — EIP-8130 (native account abstraction)

EIP-8130 puts account abstraction **in the protocol**. Accounts are portable
across EVM chains, support multiple signer types, key rotation without changing
address, and native ERC-8168 gas sponsorship. Tooling lives in
`viem/experimental/eip8130` (payer: `viem/experimental/eip8168`).

## Setup

- **Spec:** https://eip.tools/eip/8130 · payer: https://eip.tools/eip/8168
- **viem:** `bun add "viem@github:chunter-cb/viem#feat/eip-8130"`
- **Vibenet RPC:** `https://rpc.vibes.base.org` (reads + broadcast)
- **Vibenet payer:** `https://vibes.base.org/api/vibenet/account/payer`

```ts
import { newSmartAccount8130, sendCalls8130 } from "viem/experimental/eip8130";
import { createPayerClient, sendSponsoredCalls } from "viem/experimental/eip8168";
```

Vibenet is alpha — expect occasional builder lag. Hosted payer co-signs with
`mode: "sign"`; you broadcast on the public RPC. Floor `gas` generously.

## 1. Create an account

```ts
import { createPublicClient, http, parseEther } from "viem";
import {
  newSmartAccount8130, sendCalls8130, estimateGas8130,
  waitForTransactionReceipt8130, allPhasesSucceeded, key,
} from "viem/experimental/eip8130";

const client = createPublicClient({
  chain: {
    id: 84538453,
    name: "vibenet",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: ["https://rpc.vibes.base.org"] } },
  },
  transport: http(),
});

const account = newSmartAccount8130({ signer: key.k1("0x…privateKey") });
// account.address is deterministic (CREATE2) before any tx.
```

## 2. Send a transaction

First tx deploys the account and runs the batch atomically. Include
`account.createChange` only once.

```ts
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
  gas: (gas * 120n) / 100n,
});
const receipt = await waitForTransactionReceipt8130(client, { hash });
if (!allPhasesSucceeded(receipt)) throw new Error("a phase reverted");
```

**Sponsored (Vibenet):** payer co-signs; you broadcast.

```ts
const payer = createPayerClient({
  url: "https://vibes.base.org/api/vibenet/account/payer",
});
const cosigned = await sendSponsoredCalls(client, {
  account,
  payerClient: payer,
  mode: "sign",
  accountChanges: [account.createChange], // optional
  calls,
  gas: 2_000_000n,
  context: { flow: "transact" },
});
const hash = await client.request({
  method: "eth_sendRawTransaction",
  params: [cosigned.signedTransaction ?? cosigned],
});
```

## 3. Rotate an owner (config change)

Read the **live** local sequence, then authorize + revoke in one signed change.
If the tx lands, the change applied (invalid config changes cannot be included).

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
    authorizeActor(key.k1("0x…newOwner"), { scope: actorScope.sender }),
    revokeActor(key.k1("0x…oldOwner")),
  ],
  { chainId: client.chain.id, sequence: Number(local) },
);
await sendCalls8130(client, {
  account,
  accountChanges: [rotate],
  calls: [],
  gas: 200_000n,
});
```

Confirm with `isActor8130` / `getActorConfig8130` (poll briefly if state lags
the receipt by ~1 block). Do not rely on `receipt.logs` alone.

## Practical rules

- Only the **first** tx includes `account.createChange`.
- Never hardcode the config sequence — always read it live.
- Use `getEip8130Deployment(chainId)` for contract addresses; never borrow
  another chain's deployment.
- For session keys / policies, see the site guide (`/guide/session-keys`) and
  https://gist.github.com/chunter-cb/bf70c53a5ab6d8361ce7f4215b776114

## Reference

- Guide: `/guide/getting-started`, `/guide/creating-accounts`,
  `/guide/sending-transactions`, `/guide/keys-and-scopes`
- API: `src/experimental/eip8130/index.ts` on the viem fork
