# EIP-8130 / Vibenet — findings log for the Base team

Running log, appended as findings happen (setup friction counts as a finding).
Environment: Vibenet (chain id 84538453), viem fork `chunter-cb/viem#feat/eip-8130`,
npm + node v24, macOS.

---

## Setup friction
- **Can't use npm i for installing**
  -  `npm i viem@github:chunter-cb/viem#feat/eip-8130`
  fails with `--min-release-age cannot be provided when using --before`: 
  - So tried: `npm_config_min_release_age=0 npm i …`. build fails with `EUNSUPPORTEDPROTOCOL: Unsupported URL Type "catalog:"` — the viem monorepo uses pnpm catalogs, which npm doesn't
  understand. So just shallow-clone the fork, build with `npx pnpm`, `npm pack` the package, install the tarball.

## 0x79 transaction type not supported - misleading error 
Doing `newSmartAccount8130()` create+batch failed with
`transaction type not supported`. In reality, was an *expired* transaction.
  - This tx was by default nonce-free. But the default nonce-free expiry window is 10s
  - Somehow Vibenet was running ~60s ahead of my machine clock (based on the chain head), so a tx signed with `expiry = localNow + 10s` was already-expired.

## When Upgrading a bare EOA to 8130 (A1): footguns
- **`receipt.status: 0x0` hides an account-change that actually applied.** In
  one run, I created a TX which did two things: delegating my EOA to 8130 contract and then doing a simpel ETH transfer with it. The tx reverted (`status 0x0`), yet the EIP-7702 delegation *stuck* (EOA had code). I.E. the account-changes (delegation) and call-phase execution have **independent** success, and the top-level `receipt.status` reflects only the calls. A naive integrator watching `receipt.status` alone would conclude "nothing happened" when their account was in fact upgraded. This should be flagged separately.

- It seems like in ONE tx I can't Delegate-and-execute (some tx with my upgraded EOA). Instead delegation has to be its own tx?

- **`eth_estimateGas` gives a false, non-deterministic `delegation cannot replace non-delegation code` when delegating a fresh new EOA??**. We skipped `estimateGas8130` and just sent the TX and it worked fine. 

## Key rotation 
* **key rotation for EOA upgraded to 8130 is not real** - feels like a footgun, because the eoa key still can do things like spend all the money via legacy tx and do contract calls + clear delegation. Doesn't really protect the account then in the event of a key leak. Key rotation isn't real. 
* **Rotating an upgraded EOA needs TWO txs** — can't revoke the default EOA in a tx it signs . Said another way, You cannot revoke and authorise in the same tx, if revoking the key you are using for authorising. Key A revokes A will be rejected. 
* Also means **An 8130 account can't be made adminles**s — the sending actor can't revoke itself (nice anti-brick property) [CONFIRMED, A2 Inc 5]
- **Error-message nit: `actor is not bound` for a self-revoke is misleading** — the actor IS bound at tx start. A dedicated "cannot revoke the acting actor / cannot remove the last admin" would be clearer.

## Batch Calls/ Call phases (a3)
- **param difference: `calls` shape differs between `sendCalls8130` and `estimateGas8130`** -  `sendCalls8130` accepts a flat `AaCall[]` OR a nested `AaCalls` (phases) and normalizes via `toPhases`. `estimateGas8130` accepts nested-only. Fix: normalize in both, or reject flat in both.
- **`receipt.status` doesn't show account changes status** or partial call-phase status (would say failed even if first n phases pass)
- **Account-change failure = whole tx rejected, not a silent no-op.**  Skill says *"a skipped authorize can still report status: success … sequence correctness is the usual silent-no-op cause."* But an 8130 tx with BOTH accountChanges + calls, where the accountChanges are designed to fail (stale sequence, wrong actorId, revoking the key I'm signing with), **throws at send** (`EIP-8130 validation failed: …`) — rejected at validation, never mined, no receipt, and the calls skip. Loud validation failure, not a silent skip; never even reaches a `status` (0x0 is the calls-revert case, not this).