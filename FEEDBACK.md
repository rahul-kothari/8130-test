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
