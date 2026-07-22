# EIP-8130 / Vibenet — findings log for the Base team

Running log, appended as findings happen (setup friction counts as a finding).
Environment: Vibenet (chain id 84538453), viem fork `chunter-cb/viem#feat/eip-8130`,
npm + node v24, macOS.

---

## 2026-07-21 — Setup friction

- **Installing the viem fork as a git dependency breaks under npm's
  `min-release-age` supply-chain setting.** `npm i viem@github:chunter-cb/viem#feat/eip-8130`
  fails with `--min-release-age cannot be provided when using --before`: the
  outer npm translates `min-release-age` into `--before` for the nested install
  that builds the git dep, and the nested npm sees both and exits. Workaround:
  `npm_config_min_release_age=0 npm i …`. Anyone with the (recommended!)
  supply-chain setting in `~/.npmrc` hits this on the documented install
  command. Suggest Base docs mention it, or publish the fork as a scoped npm
  package / tarball so `bun add github:` isn't the only smooth path.
- **npm cannot install the fork from GitHub at all.** After working around the
  above, the nested build fails with `EUNSUPPORTEDPROTOCOL: Unsupported URL
  Type "catalog:"` — the viem monorepo uses pnpm catalogs, which npm doesn't
  understand. Net: the documented install only works with bun (or pnpm), and
  npm users are locked out. Workaround we used: shallow-clone the fork, build
  with `npx pnpm`, `npm pack` the package, install the tarball. Publishing a
  prebuilt tarball or scoped package would remove this wall entirely.

## 2026-07-22 — Nonce-free expiry + a badly misleading error ⚠️

Context: a self-paid `newSmartAccount8130` create+batch failed for ~a day with
`transaction type not supported`, which read as "the devnet can't process
`AA_TX_TYPE`." It was neither of those. Two distinct, actionable issues:

- **`transaction type not supported` is a dangerously misleading error for an
  *expired* transaction.** A nonce-free (expiring) `0x79` tx whose `expiry` has
  already lapsed by the time the node validates it is rejected with this exact
  string — identical to what a node that genuinely doesn't support the tx type
  would return. This cost a full day of misdiagnosis (we concluded native AA was
  disabled devnet-wide). Please return a distinct, accurate error for the
  expired case (e.g. "transaction expired: expiry N < block timestamp M").

- **The default nonce-free expiry window (`nonceFreeMaxExpiryWindow = 10s`) is
  too tight for Vibenet's clock skew.** The chain head ran ~60s ahead of the
  local machine clock, so a tx signed with `expiry = localNow + 10s` was *born
  already-expired* (observed: expiry `09:56:58Z` vs chain head `09:58:01Z`).
  Restricted actors — notably session keys authorized as `POLICY` without the
  `NONCE` bit — are *forced* into nonce-free mode, so they will hit this even
  when an admin owner can avoid it via ordered nonces. Suggestions: widen the
  default window, derive `expiry` from the chain clock rather than local time,
  and/or surface the skew.

Note (self-inflicted, not a Base bug, logged for completeness): our fork clone
had gone stale (shallow clone, commit `ca4c291`), which forced admin actors into
nonce-free mode. Branch tip `467aeee` ("admin actors may use ordered nonces")
plus an explicit `nonceKey: 0n` resolves it. Lesson baked into our workflow:
re-fetch/rebuild the fork at the start of each work session (`npm run update-fork`).

## 2026-07-22 — Upgrading a bare EOA (A1): two footguns

Trying to upgrade a funded bare EOA in place: one `0x79` tx carrying
`accountChanges: [account.delegate(DefaultAccount)]` + a batched ETH sweep.

- **`receipt.status: 0x0` hides an account-change that actually applied.** In
  one run the tx reverted (`status 0x0`), yet the EIP-7702 delegation *stuck* —
  code at the address afterward was `0xef0100…58da…` (the designator), while the
  batched sweep did not execute. So account-changes (delegation) and call-phase
  execution have **independent** success, and the top-level `receipt.status`
  reflects only the calls. A naive integrator watching `receipt.status` alone
  would conclude "nothing happened" when their account was in fact upgraded.
  Please surface per-change status (delegation/config applied?) distinctly from
  call-phase status, and don't let a reverted call flip the top-level status to
  `0x0` while a change silently persists.

- **Delegate-and-execute in ONE tx reverts, but delegate-THEN-execute in two
  separate txs works.** Confirmed empirically:
  - One tx (`accountChanges: [delegate]` + `calls: [sweep]`): delegation applied,
    calls reverted (`status 0x0`).
  - Two txs — tx1 `accountChanges: [delegate], calls: []` → `status 0x1`, code
    becomes `0xef0100…`; tx2 `calls: [transfer]` (no accountChanges) → `status
    0x1`, funds delivered (recipient +0.01 ETH, verified at the block boundary).
  Note this **disproves** my earlier "needs config initialized first" guess: tx2
  did NO config init and still authorized via the implicit ecrecover self-actor,
  exactly as the fork docs claim. So the one-tx failure is about
  atomicity/ordering (executing calls in the same tx that installs the
  delegation), not a missing config. Recommendation: either support atomic
  delegate-and-execute, or document upgrade explicitly as a two-step
  delegate-then-use flow.
- **`eth_estimateGas` gives a false, non-deterministic `delegation cannot
  replace non-delegation code` on a provably-empty account** (code `0x`, nonce
  `0`), blocking estimation entirely — yet the actual send path accepts the same
  delegation fine (we skipped `estimateGas8130` and passed fixed gas). So the bug
  is in the estimate/simulation path, not validation. It was intermittent: the
  same request succeeded ~15 min earlier with no chain reset. Estimation needs to
  simulate the delegation consistently with the execution path.
- **Meta (bit our own harness):** every post-tx state read — balances, not just
  code — lags the receipt ~1 block (~2s). Reading a recipient balance right after
  the receipt showed a false "no transfer." Any success check must poll.
