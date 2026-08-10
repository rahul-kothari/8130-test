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

## A Vibenet reset silently breaks every client (2026-07-30, start of A6)

Vibenet was reset + the contracts REDEPLOYED with new bytecode. Nothing errors
usefully — you just get a dead devnet. Three separate breakages, none announced:

1. **Host moved.** `vibes.base.org/*` now 302s to `chain.base.org/vibenet`. The
   faucet API (`POST /api/vibenet/faucet/drip`) and the hosted payer
   (`/api/vibenet/account/payer`) are 302 → 404 at the new host; the faucet page
   is `chain.base.org/vibenet/faucet`. RPC is unchanged (`rpc.vibes.base.org`).
   My faucet helper "succeeded" against a 302 and returned 0 ETH.
2. **The viem fork's deployment map is stale.** `canonicalEip8130Deployment` is
   documented as bytecode-derived and therefore chain-independent — but the
   redeploy recompiled 6 of 9 contracts, so 6 addresses moved. `getCode` at the
   fork's `accountConfiguration` returns `0x`. Every 8130 call fails on a chain
   that is running 8130 fine. Fork tip `467aeee` still ships the old map.
3. **The new addresses are published, but nowhere you'd look.** There IS a
   machine-readable `GET api.vibes.base.org/api/vibenet/contracts` (returns all 9
   addresses + `_commit`) — it's just not linked from `chain.base.org/vibenet`, not
   in the Cobalt docs, and not read by the fork. Before finding it I recovered the
   addresses the hard way: binary-search `getCode` for a contract that *did*
   survive, pull the deployer (`0xfedb…9ef0`), replay its 9 Nick's-factory txs
   (blocks 31–39), recompute the CREATE2 addresses, fingerprint each by selector.
   Both routes agree. Please link that endpoint from the devnet page and have the
   fork read it.

Asks: link/publish the `/contracts` endpoint and have the fork read it per chain;
version the devnet so a client can detect a reset; make the faucet/payer endpoints
redirect properly instead of 404.

| contract | fork `canonical` | live Vibenet (block 31–39) |
|---|---|---|
| `accountConfiguration` | `0x53648Cf0…1555` | **`0xD4880D132f1cD8C8D107EF1f0268705FF807051A`** |
| `accounts.default` | `0x58da469e…EebD` | **`0x8670bF072fE30d48AD76ed716C0396458aD6CE5d`** |
| `accounts.defaultHighRate` | `0x23Fe6949…C92a` | **`0xc5d326f45149D4204808f11a7966DC752e923f10`** |
| `authenticators.p256` | `0xf8847a74…f0f8` | unchanged |
| `authenticators.webAuthn` | `0x871c72d3…1EF7` | unchanged |
| `authenticators.alwaysValid` | `0xA550545D…f9F9` | unchanged |
| `authenticators.delegate` | `0xbb73E387…14C2` | **`0x47992389f2105Bc1004AE69C3d7B1c7676f47d61`** |
| `policies.manager` | `0x6e9E6277…4306` | **`0xEa3364F7671267b5B6C4E87E5bc76F02EC295683`** |
| `policies.sessionPolicy` | `0x58ef2d57…04Dc` | **`0x270E58e8F5ecBD8B588B0cA20b4186D8fBf7f702`** |

- **`defineSessionPolicy` defaults to the BASE SEPOLIA policy addresses**, not the
  connected chain's. Omit `policy`/`manager` on Vibenet and you commit to a
  contract that isn't there — and the commitment still computes fine, so it fails
  later at execute, not at authorize. Default should be chain-derived or required.

## Session policies (a6)
- **RECOMMENDATION: the cost curve is backwards for the intended use case — setup is nearly free, every use is expensive.** Authorizing a policy costs a constant 52 B of storage no matter how elaborate the rules; then every single transaction re-ships and re-hashes the entire rule set forever. That's the right shape for a policy used a handful of times and the wrong shape for a trading key or a game session — exactly what session keys are for. To be fair to the design, we modelled the obvious fix and **it is worse**: storing the config in the manager and reading it back costs 35,700 gas/tx (17 cold SLOADs) for our 544 B policy versus 2,932 gas of calldata to re-send it — 12x worse, and it never pays back. Cold SLOAD at 2,100/word dwarfs calldata at ~172/word. So on execution gas the current design is correct, and we're not asking for storage. What we're asking for is to stop paying for *padding and repetition*:
  1. **A packed encoding.** 481 of our 544 config bytes are zeros — ABI offset and length words wrapping ~63 bytes of actual information. A purpose-built encoding cuts that several-fold with no security change and no storage. Cheapest win available.
  2. **A merkle-proof allowlist variant.** Put the root in the committed config, send one leaf + proof at execute time. Modelled at ~6,768 vs 9,792 gas/tx for 50 recipients, and the gap grows as O(log n) vs O(n). Worth it above ~20 entries.
  3. **Collapse the hops.** ~44k of the ~53k steady-state overhead is the account→manager→policy→account call chain, not calldata. If one contract can be both manager and policy, that's the single biggest line item.
  Caveat we can't yet settle: on an L2 calldata also carries an L1 data fee, which execution gas doesn't. Storing becomes cheaper once calldata effectively costs >12x L2 gas — plausible on Base. We'll re-measure on Base Sepolia; the L1 fee decides whether "store it" is genuinely off the table or the best option.
- **A policy taxes EVERY session-key tx, linearly in policy size — and it's undocumented.** The account stores only 52 B (`manager(20) || commitment(32)`), but the session key must ship the FULL `PolicyBinding` (whole rule set) in calldata on every single tx, and the manager re-hashes it each time. Measured on the deployed contracts (read-only): the same 1-USDV transfer is 68 B sent by an admin vs 740 B / 1124 B / 2692 B via a session key with an empty / realistic / 50-recipient policy. Overhead = exactly **580 B fixed wrapper + len(policyConfig)**, per tx, forever. `commitmentOf` alone estimates 27k/33k/50k gas across those sizes. On an OP-stack chain calldata drives the L1 data fee, so a fat allowlist is a recurring per-tx cost, not a one-time authorize cost. Docs should say this; big allowlists probably want a merkle-proof policy variant instead.
- **Good news: commitment parity holds.** viem's offline `commitmentOf` == the deployed `PolicyManager.commitmentOf` byte-for-byte across all three config sizes, and `salt` cleanly separates identical rule sets into distinct commitments.
- Vibenet backend build bumped `a49cb0ad7` → `5761d838a` mid-day while the node/contract mismatch (below) stayed broken — deploys are happening, so hopefully the fix ships soon.

### Session-key scope: the docs are wrong, and only ONE bit actually decides
Authorized session keys with 7 different scopes (same account, same commitment) and had each attempt the identical allowed transfer:

| scope | | result |
|---|---|---|
| `0x06` | `policy\|nonce` — **what the skill file says to use** | ❌ `actor scope insufficient` |
| `0x03` | `policy\|sender` | ❌ `actor scope insufficient` |
| `0x0a` | `policy\|selfPayer` | ✅ works (nonce-free) |
| `0x0b` | `policy\|sender\|selfPayer` | ✅ works |
| `0x0e` | `policy\|nonce\|selfPayer` | ✅ works (ordered nonces) |
| `0x0f` | `policy\|sender\|nonce\|selfPayer` | ✅ works |

- **`SCOPE_SELF_PAYER` is the whole story for a self-paid session key.** It is the only bit that decides accept vs reject; `SENDER` and `NONCE` change nothing about validity (NONCE only picks ordered vs nonce-free). No doc says this: the skill file says `policy|nonce` "NOT sender", viem's `defineSessionPolicy` example says `sender`, viem's `authorizeActor` docstring says POLICY-only and mentions selfPayer only in passing. None is a working recipe. Please publish one.
- **…but `policy|nonce` isn't broken, it's SPONSORED-ONLY — and that's a nice property nobody documents.** The same key rejected with `actor scope insufficient` when self-paying MINES fine when a payer sponsors it (`status 0x1`, account ETH delta exactly 0). So `SELF_PAYER` doesn't mean "the key has funds" (a session key holds nothing and is never the tx sender — the ACCOUNT is); it means "this actor may spend the ACCOUNT's ETH on gas". Withholding it yields a session key that provably cannot drain your ETH via gas, only act when someone sponsors it. That's the right default for a dapp session key and deserves to be stated, not discovered.
- **`actor scope insufficient` doesn't say WHICH bit is missing.** Five bits, wrong docs — it's a guessing game. Name the missing scope in the error.

### Intermittent silent tx drops (NOT semantics — I misread this twice)
Twice I saw a tx accepted by `eth_sendRawTransaction` (hash returned) that then never mined — no receipt, no pool entry, no error — and both times I initially attributed it to the transaction's *content*. Re-running the identical cases proved otherwise: `0x0f` mines fine, and the manager-bypass reverts cleanly. So **Vibenet intermittently drops valid transactions silently.** That is its own bug, and a nasty one for anyone debugging: it masquerades as a deterministic semantic rejection and sends you chasing a nonexistent rule. Anything accepted at `eth_sendRawTransaction` should either mine or surface a reason.

### Policy enforcement + real gas cost (measured end-to-end)
Policy: ≤100 USDV/week, `transfer` only on USDV, one allowlisted recipient, 7-day expiry.

- **Violations REVERT — they do not silently skip.** I expected skip (an `ExecutionSkipped` event exists in the manager ABI). Wrong: wrong-recipient, wrong-selector, and over-limit all mine with `status 0x0`, `allPhasesSucceeded false`, no manager event, nothing moved. Clean and loud — good. `ExecutionSkipped` appears unused on the single-`execute` path.
- **The protocol gate holds, and also reverts cleanly.** A policy-scoped key that calls its target DIRECTLY, skipping the manager, mines `status 0x0` at ~30k gas — 3/3 attempts, with a manager-routed control succeeding in the same run. `SCOPE_POLICY` really does confine the actor to its manager.
- **Failed attempts don't consume budget.** Spend stayed at exactly 10 USDV after a rejected 95 USDV attempt.
- **Spend window is TUMBLING, not rolling** — `getCurrentSpend` returns a fixed `{start, end}` exactly `period` apart. "100/week" therefore permits ~200 across a boundary. Worth documenting.
- **Two actors sharing one commitment share ONE budget** (confirmed: two different session keys spent 1 USDV each, counter read 2 USDV). So "rotate the session key, keep the rules" silently inherits the spent budget unless you change `salt`.
- **Gas: a policy costs ~70.5k extra gas per transaction, forever.** Same 10-USDV transfer: **111,164 gas via the session key vs 40,607 direct** — a 2.7× multiplier — *plus* 1,124 bytes of calldata vs 68. Authorizing costs 151,936 gas once (two actors in one change). So the per-tx overhead is a fixed execution floor (extra hop + commitment recompute + spend SSTORE) on top of the calldata cost that scales with rule-set size.
- **Scope violations are caught at VALIDATION (free), policy violations at EXECUTION (paid). That asymmetry is the whole griefing vector.** A wrong scope throws at send: no hash, no receipt, no gas. A policy violation mines `status 0x0` and burns gas — measured, the payer really loses ETH on a transaction that could never have succeeded. Both are "this actor isn't allowed to do this", but only one is free to reject. The policy preimage is fully available at validation time (it's in the calldata, and `commitmentOf` + the gating views are `pure`), so a node *could* evaluate the policy before admitting the tx and reject it the same way it rejects a bad scope. That single change would make sponsored griefing impossible instead of merely expensive.
- **Sponsored griefing is real and unmitigated: the payer funds transactions the policy was always going to reject.** A doomed sponsored session-key call (recipient not on the allowlist) mines `status 0x0` and the hosted payer pays for it — measured across settled balances: `PAYER paid 0.000129366651000334 ETH · ACCOUNT paid 0`. The payer neither simulates it away nor refuses up-front. Since a `policy|nonce` key is sponsored-only by design, a compromised or malicious session key can burn a sponsor's ETH indefinitely at zero cost to itself, while never once satisfying its own policy. The policy check happens *after* the payer commits. Payers need either a pre-broadcast policy simulation or a per-actor failure budget.
- **You cannot ask an account who controls it — but the events do let you rebuild it.** `AccountConfiguration` answers only about an `actorId` you already know (`isActor`, `getActorConfig`, `getPolicy` all take one as input). No enumeration in state. The saving grace: BOTH event topics are indexed —
  `ActorAuthorized(address indexed account, bytes32 indexed actorId, bytes actorData)` — so logs answer it in **both** directions, verified on-chain:
  - **account → actors** (which keys can move this account): filter by `account`. ✅
  - **actor → accounts** (where can this leaked key act?): filter by `actorId`. ✅ Authorized one key on two accounts, revoked it from one; a raw `eth_getLogs` with topics `[sig, null, actorId]` returned exactly those 2 accounts.
  - **full changelog**: every authorize/revoke carries block + tx, so an ordered audit trail reconstructs cleanly.
  Remaining asks: a `getActors(account)` view (or an actor count) so current state doesn't require log replay, and note the RPC caps `eth_getLogs` at 100k blocks, so any of this is a paged scan — on mainnet, an indexer.
- **viem bug: a wildcard-then-value topic filter is silently dropped.** `getLogs({ event, args: { actorId } })` — specifying only the *second* indexed param — returns **0 logs**, and the explicit `topics: [sig, null, actorId]` form returns **every** log (137/213 in my runs) instead of the 2 matching. The node handles both correctly; only viem mis-encodes. This silently turns "where can this key act?" into "nowhere" — a dangerous wrong answer for a security query. Workaround: `client.request({ method: 'eth_getLogs', … })` directly.
- **2D nonce reads are stale and can go BACKWARDS.** Sweeping `eth_getTransactionCount` (via `getTransactionCount8130`) across nonce channels 0/7/42 while sending on each, polling until two consecutive reads agreed, channel 0 read `4` and then `3` on the next step. **A nonce counter decreasing is impossible**, so the RPC is serving these reads from replicas that lag inconsistently — "two equal reads" is not enough to settle them. This cost me real time: it first looked like nonce channels were not independent (a channel-42 tx appearing to bump channel 0). The per-channel signal is actually clean — every channel incremented exactly once per tx sent on it (ch7 `0→1→2`, ch42 `0→1`) — the cross-talk was purely read noise. Same root cause as the balance-read lag that made a successful transfer look like a silent skip. Please make reads consistent, or document that they are replica-served and must be confirmed against a block number.
- **An undocumented cap on actor changes per config change, reported as the wrong error.** One config change carrying 7 actor changes (6 session keys + the manager) is rejected with `transaction type not supported` at both 1.0M and 1.4M gas; 5 changes in the same shape succeed. So it isn't gas. Exact boundary not pinned down. `transaction type not supported` is now the third distinct failure hiding behind that one string (the others: a lapsed nonce-free expiry, and this).
- **The whole `trustedExecutor` concept is confusing, and the naming is most of the problem.** It reads like a role ("a trusted executor") when it is actually an *authenticator type* — a way of proving identity, sitting in the same field as `ecrecover` / `p256` / `webAuthn`. Those three mean "prove it with a signature"; this one means "prove it by being `msg.sender`", which is the only option available to a contract, since contracts cannot sign. Compounding it: (a) `key.trustedExecutor(addr)` looks like it mints a key, but there is no key; (b) its authenticator address `0xbe114b…` **has no code and is in no deployment list**, so it looks like a misconfiguration; (c) nothing explains *why* a session-key setup needs a second actor at all — the answer, that the manager has to call back into your account to perform the action and the account must therefore trust it by address, is never stated. Suggested framing for the docs: "authenticators answer *how does this actor prove who it is?* — by signature (k1/p256/webAuthn) or by being the caller (trustedExecutor, for contracts)." Also worth stating plainly that this grants a Base-authored, explicitly-unaudited contract a `SENDER`-scoped actor slot on the user's account.
- **`SCOPE_SENDER` on a policy actor changes nothing — so why is it accepted?** viem's `authorizeActor` docstring says "do NOT add `SCOPE_SENDER` (the policy gate governs regardless)", and measurement agrees: `0x0e` vs `0x0f` and `0x0a` vs `0x0b` behave identically, and `0x03` (`policy|sender`) fails for the same missing-`SELF_PAYER` reason as `0x06`. So the bit is silently redundant when `SCOPE_POLICY` is set. Two problems: a reader reasonably assumes `sender` grants ungated origination (it does not — the policy gate still applies), and viem's own `defineSessionPolicy` example *recommends* `scope: actorScope.sender`, contradicting its own `authorizeActor` docstring. Either reject `SENDER|POLICY` at authorize time as a contradiction, or document that `POLICY` always wins — but don't accept a bit that means nothing.
- **`trustedExecutorAuthenticator` (`0xbe114b…`) has NO code** and isn't in `/contracts`, yet authorizing against it succeeds — it's a sentinel the node special-cases, like the ecrecover `0x…01`. Undocumented; worth saying so, since "authenticator address with no contract" looks like a misconfiguration.

## 🔴 BLOCKER: the node and the contracts disagree — every 8130 account is bricked

Worse than stale addresses. On build `a49cb0ad7` the execution client still
enshrines `ACCOUNT_CONFIG_ADDRESS = 0x53648Cf0…1555` (the OLD address, which has
**no code**), while `AccountConfiguration` was redeployed to `0xD4880D13…051A`.
Proved by elimination — same create change, only the CREATE2 deployer varied:

```
sender derived w/ 0xd4880d13… (live /contracts) -> REJECTED "create address does not match the sender"
sender derived w/ 0x53648Cf0… (fork/old)        -> passed validation, failed only on "insufficient funds"
```

So the node derives addresses from a codeless address, and every config
read/write goes to it. Calling a codeless address succeeds and returns empty, so
**config operations silently no-op instead of reverting.** Consequences, all
reproduced on-chain:

- **A fresh CREATE2 account is dead on arrival, and it looks fine.** The create tx
  mines `status 0x1`, `allPhasesSucceeded`, the 45-byte ERC-1167 proxy really is
  deployed, funds are accepted — but the `initialActors` never persist. Second tx:
  `EIP-8130 validation failed: actor is not bound`. The account can never transact
  again and its ETH is unrecoverable. Nothing anywhere reports a failure.
- **Config changes never apply.** On a delegated EOA, `authorizeActor` at the
  correct sequence is accepted by the RPC (returns a hash) and then **silently
  dropped** — never mined, gone from the pool, no receipt, no error. Any other
  sequence gives `config change sequence mismatch`. The sequence counter never
  bumps off 0, which is also why the live sequence can't be read at all: the
  getters are on the contract at the *other* address, which holds no state.
- **What still works:** the EOA/7702 path. `delegate(impl)` mines and code becomes
  `0xef0100<DefaultAccount>`, and subsequent batched calls execute `status 0x1`.
  Delegation is applied natively by the client; only *actor config* routes through
  the missing contract. So plain batching works and everything key/scope/policy
  related does not.

This blocks A6/A7 entirely (both need `authorizeActor`) and re-blocks A2/A3.

Asks:
1. Redeploy `AccountConfiguration` to the address the client enshrines, or ship a
   client build that enshrines the deployed one — and gate devnet promotion on a
   create→2nd-tx smoke test, which would have caught this immediately.
2. **A config write to a codeless `ACCOUNT_CONFIG_ADDRESS` must halt the tx**, not
   no-op. Losing funds to a bricked account that reported `status 0x1` is the worst
   possible failure mode.
3. Expose the enshrined `ACCOUNT_CONFIG_ADDRESS` over RPC so a client can detect
   this mismatch itself instead of inferring it from a rejected transaction.
4. A validated-then-silently-dropped tx (hash returned, never mined, never in the
   pool) should surface *some* error.