# EIP-8130 on Base Vibenet — a hands-on POC

Learning [EIP-8130](https://www.eip8130.com) (native account abstraction) by
building against Base's **Vibenet** devnet, and logging concrete feedback for
the Base team along the way.

Two demos are planned (see [PLAN.md](PLAN.md)):

- **Demo A — "EOA grows up":** upgrade a funded EOA in place, rotate keys, turn
  it into a quasi-multi-sig, design DeFi session-key policies, and compare with
  Safe.
- **Demo B — app compatibility:** show a normal Solidity app needs zero changes,
  demo sponsored `approve → deposit → revoke` batching, and map exactly which
  common dapp patterns break for which account states.

## ⚠️ Current status: paused

Vibenet currently **rejects native `AA_TX_TYPE` (`0x79`) transactions** — the
public RPC returns `transaction type not supported`, and the hosted payer
reports *"broadcasting is disabled (the devnet can't process AA_TX_TYPE yet)"*,
even though all 8130 system contracts are deployed. The chain looks freshly
reset. Until it re-enables the transaction type, the demos are blocked. Full
detail and all other findings are in [FEEDBACK.md](FEEDBACK.md).

## Setup

Requires **node ≥ 24** (native TypeScript execution) and
[Foundry](https://getfoundry.sh) (for the demo contracts).

The 8130 tooling lives in a viem fork (`chunter-cb/viem#feat/eip-8130`).
**npm cannot install it directly from GitHub** — the viem monorepo uses pnpm
`catalog:` dependencies npm can't resolve (details in FEEDBACK.md). Working
path is to build the fork locally and install the built package:

```bash
git clone --depth 1 --branch feat/eip-8130 \
  https://github.com/chunter-cb/viem vendor/viem-fork
cd vendor/viem-fork
npx pnpm@10.33.2 install --ignore-scripts
npx pnpm@10.33.2 run build
cd ../..
npm install ./vendor/viem-fork/src   # installs the built fork as `viem`
```

Then copy `.env.example` to `.env` and fill in throwaway devnet keys (fund them
via the faucet API — see `lib/faucet.ts`, or `https://vibes.base.org/faucet`).

## Run

```bash
npm run smoke        # toolchain sanity check against Vibenet
```

The smoke test currently fails at the broadcast step — that is the devnet
block described above, not a setup problem.

## Layout

| Path | What |
|------|------|
| `lib/chain.ts` | Vibenet chain config, public client, payer + token addresses |
| `lib/faucet.ts` | reverse-engineered Vibenet faucet API |
| `scripts/00-smoke.ts` | sponsored account create + send (toolchain check) |
| `contracts/` | Foundry project for demo contracts (currently just config) |
| `PLAN.md` | full demo plan + phase status |
| `FEEDBACK.md` | running findings log for the Base team |

Vibenet: chain id `84538453`, RPC `https://rpc.vibes.base.org`,
explorer `https://explorer.vibes.base.org`.
