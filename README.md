# EIP-8130 on Base Vibenet — a hands-on POC

Learning [EIP-8130](https://www.eip8130.com) (native account abstraction) by
building against Base's **Vibenet** devnet, and logging concrete feedback for the
Base team along the way.

Two demos (see [PLAN.md](PLAN.md)):

- **Demo A — "EOA grows up":** upgrade a funded EOA in place, rotate keys, turn it
  into a quasi-multisig, design DeFi session-key policies, and compare with Safe.
- **Demo B — app compatibility:** show a normal Solidity app needs zero changes,
  demo sponsored `approve → deposit → revoke` batching, and map which common dapp
  patterns break for which account states.

## Status

`0x79` (native `AA_TX_TYPE`) works on Vibenet's public RPC — an early "transaction
type not supported" scare turned out to be an expired-nonce + stale-fork
misdiagnosis (see [FEEDBACK.md](FEEDBACK.md)). Done so far:

- **A1 — upgrade an EOA in place:** two-step (delegate, then batch), address
  unchanged. Also shows account-changes and calls succeed *independently*
  (`receipt.status` is not a reliable check for an account change).
- **A2 — key rotation + root-key attack:** rotating an *upgraded EOA* leaves a
  permanent 7702 backdoor (the revoked key still spends via a legacy tx and can
  strip 8130 entirely); a *fresh CREATE2* account rotates for real; and an account
  can't be made adminless (the signing actor can't revoke itself).

## Setup

Requires **node ≥ 24** (native TypeScript execution) and
[Foundry](https://getfoundry.sh) (for the demo contracts).

The 8130 tooling lives in a viem fork (`chunter-cb/viem#feat/eip-8130`). **npm
cannot install it directly from GitHub** — the viem monorepo uses pnpm `catalog:`
deps npm can't resolve (details in FEEDBACK.md). Build the fork locally and
install the built package:

```bash
git clone --depth 1 --branch feat/eip-8130 \
  https://github.com/chunter-cb/viem vendor/viem-fork
cd vendor/viem-fork
npx pnpm@10.33.2 install --ignore-scripts
npx pnpm@10.33.2 run build
cd ../..
npm install ./vendor/viem-fork/src   # installs the built fork as `viem`
```

Funding: the Vibenet faucet is IP-rate-limited, so scripts transfer ETH from a
shared funder EOA. Create one and paste its key into `.env`:

```bash
node scripts/setup-funder.ts     # prints FUNDER_KEY=0x… — paste into .env
```

(No funder in `.env`? scripts fall back to the faucet automatically.)

## Run

```bash
npm run smoke                                 # toolchain sanity: 0x79 create + batch
node scripts/a1-upgrade-in-place.ts           # A1: upgrade EOA in place + independence demo
node scripts/a2-1-eoa-rotation-backdoor.ts    # A2: upgraded-EOA rotation backdoor
node scripts/a2-2-adminless-probe.ts          # A2: adminless is impossible
```

## Layout

| Path | What |
|------|------|
| `lib/chain.ts` | Vibenet chain config, public client, payer + token addresses |
| `lib/faucet.ts` | reverse-engineered Vibenet faucet API |
| `lib/fund.ts` | funding: funder-EOA transfer, with faucet fallback |
| `lib/aa.ts` | EIP-8130 helpers (upgrade, create, read config/actors) |
| `scripts/00-smoke.ts` | account create + send (toolchain check) |
| `scripts/setup-funder.ts` | one-time: mint + faucet a funder, print `FUNDER_KEY` |
| `scripts/a1-upgrade-in-place.ts` | A1 — upgrade an EOA in place |
| `scripts/a2-1-eoa-rotation-backdoor.ts` | A2 — rotation backdoor on an upgraded EOA |
| `scripts/a2-2-adminless-probe.ts` | A2 — can't strip the last admin |
| `contracts/` | Foundry project for demo contracts (currently just config) |
| `PLAN.md` | full demo plan + status checklist |
| `FEEDBACK.md` | running findings log for the Base team |

Vibenet: chain id `84538453`, RPC `https://rpc.vibes.base.org`,
explorer `https://explorer.vibes.base.org`.
