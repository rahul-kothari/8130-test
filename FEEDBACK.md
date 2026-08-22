# EIP-8130 / Vibenet — findings log for the Base team

Running log, appended as findings happen (setup friction counts as a finding).
Environment: Vibenet (chain id 84538453), viem fork `chunter-cb/viem#feat/eip-8130`,
npm + node v24, macOS.

# Protocol Feedback
* Feels like minimal extension of 7702 with an enshrined smart account
* Still insane that almost none of the contracts are system contracts and I can configure as I feel like it
* Audit logs of accounts are good
* Beauitful gas design (adding any number of keys doesn't add any gas overhead). Policies add a fixed gas overhead per tx. 
* M-of-N multisigs are not possible but 1-of-N are.
* I wouldn't upgrade my own EOA to 8130 feels unsafe (the key rotation/revocation isn't real), but would create a brand new 8130 account
* tx.receipt() doesn't work for account changes (account change part of the tx and normal tx have independent success)
* Scopes, policies takes a bit time to understand but is very powerful!
* Privacy: TBD


# Engineering Feedback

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

- **`transaction type not supported` has THREE distinct root causes.** (1) expired nonce-free tx, (2) too many actor changes in one config change, (3) the SENDING actor's authenticator isn't in the canonical set. A better error type for each would be better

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
- **viem makes you fetch the config `sequence` by hand** but nonces are auto generated. Default it and let callers override for the offline / multichain (`chainId 0`) case.

## Session Keys stuff + policies (a6)
* Skill file says  `policy|nonce` is enough for session key to work but we get `actor scope insufficient`. Need to add `selfPayer` scope too. 
- **`actor scope insufficient` doesn't say WHICH bit is missing.** Five bits, wrong docs — it's a guessing game. Name the missing scope in the error.
- Crafted txs beyond the scope and policy to measure how failed transactions behave: **Scope violations are caught at VALIDATION (tx dropped, no cost), policy violations at EXECUTION (paid).** 
  - is this not a griefing vector for the paymaster? I guess this is something they just need to accept? 
  - Why can't policy violations also fail earlier? is that because of more ddos? If so, why isn't that the case for scope violations (that also costs some $$)
- **viem bug: a wildcard-then-value topic filter is silently dropped.** `getLogs({ event, args: { actorId } })` — specifying only the *second* indexed param — returns **0 logs**, and the explicit `topics: [sig, null, actorId]` form returns **every** log (137/213 in my runs) instead of the 2 matching. The node handles both correctly; only viem mis-encodes. This silently turns "where can this key act?" into "nowhere" — a dangerous wrong answer for a security query. Workaround: `client.request({ method: 'eth_getLogs', … })` directly.
- **2D nonce reads are stale and can go BACKWARDS.** Possibly because of vibenet stalenet. I assume its because of caches. Went away after doing reads against a block number. 

## Trusted Executor
- **The whole `trustedExecutor` concept is confusing** - It reads like a role ("a trusted executor") when it is actually an *authenticator type* (like ecrevover), but it also doesn't have a code. Its authenticator address `0xbe114b…` **has no code and is in no deployment list**, so it looks like a misconfiguration. Bit undesirable and confusing that a session-key setup needs a second actor.
- **`trustedExecutorAuthenticator` (`0xbe114b…`) has NO code** and isn't in `/contracts`, yet authorizing against it succeeds — it's a sentinel the node special-cases, like the ecrecover `0x…01`. Undocumented; worth saying so, since "authenticator address with no contract" looks like a misconfiguration.
