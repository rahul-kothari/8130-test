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
- **Skill-file / docs API drift:** the agent skill doc shows
  `newSmartAccount8130({ signer: key.k1("0x…privateKey") })`, but in the fork
  `key.k1()` takes an **address** and builds an actor identity, not a signer —
  the real call is `newSmartAccount8130({ signer: privateKeyToAccount(pk) })`.
  First-run experience fails with an opaque `pad()` TypeError.

## 2026-07-21 — Vibenet currently cannot process AA_TX_TYPE (0x79) at all ⚠️

- Public RPC rejects broadcast: `eth_sendRawTransaction` → `-32003
  transaction type not supported`.
- Hosted payer (mode "send") confirms server-side: *"Broadcasting is disabled
  (the devnet can't process AA_TX_TYPE yet)"*.
- Yet all 8130 system contracts ARE deployed (AccountConfiguration,
  DefaultAccount, PolicyManager all have code), and docs say "live today".
- Chain head was ~block 41,660 at ~2s blocks ⇒ this incarnation is ~1 day old.
  Sampled recent blocks contain only `0x7e` deposit txs — zero user txs, zero
  `0x79` ever.
- Read: the devnet reset came back up with native AA ingestion disabled.
  Docs/status don't reflect it. Suggestions: a status endpoint (or banner on
  vibes.base.org) showing whether AA_TX_TYPE is enabled, and reset
  announcements in the Telegram.

## 2026-07-21 — Compat gauntlet, round 1 (states testable without 0x79)

Real transactions against `CompatGauntlet` (0xb9953aFB…23AA on Vibenet), one
tx per pattern per account state:

| account state | tx.origin == msg.sender | code.length == 0 | 0xef0100-aware gate | tx.origin auth(self) | transfer() refund | once per block |
|---|---|---|---|---|---|---|
| plain EOA | PASS | PASS | PASS | PASS | PASS | PASS |
| 7702-delegated EOA (→ DefaultAccount) | PASS | **REVERT** | PASS | PASS | PASS | PASS |

Observations:
- The predicted "my account upgraded and my favorite dapp broke" cell is real:
  the only pattern that rejects an upgraded EOA today is the strict
  `code.length == 0` gate (old OZ `isContract` idiom). The `0xef0100`-aware
  variant fixes it.
- **Positive:** `payable(msg.sender).transfer()` (2300-gas stipend) succeeds
  against DefaultAccount-delegated code — its receive path fits the stipend.
  Many smart wallets fail this; worth keeping as a compat guarantee.
- A2 preview: after 7702 delegation the ORIGINAL key still fully controls the
  account via legacy type-2 txs (expected at protocol level). The open A2
  question remains whether 8130 config revocation can neuter it.
- Pending devnet 0x79 re-enablement: implicit-actor state, fresh CREATE2 state,
  sponsored mode (tx.origin under payer), native batching patterns, ecrecover/
  permit-after-rotation, receipt phase semantics.
