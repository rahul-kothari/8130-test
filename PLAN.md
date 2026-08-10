# EIP-8130 POC Plan

Goal: learn EIP-8130 (native AA) hands-on via Base Vibenet and produce concrete
feedback for the Base team. Two demos + a written feedback doc.

> **Working rule (repeatedly missed):** when running anything, paste the FULL verbatim
> console output into the chat — every line, no `tail`/summarizing/dropping lines.
> Rahul is here to see what actually happens.

## Status

- [x] 0 — Scaffold + smoke test — 0x79 create+batch lands; account deploys (45-byte ERC-1167 proxy).
- [x] A1 — Upgrade EOA in place — two-step (delegate, then batch), address unchanged.
- [x] A2 — Key rotation + root-key attack — upgraded-EOA backdoor CONFIRMED (revoked key still spends via legacy tx + 7702-strips 8130); adminless impossible (can't self-revoke).
- [x] A3 — Execution & receipt semantics — call phases (partial commit / atomic / skip) + account-change independence; `receipt.status` is a lossy summary, `phaseStatuses` is the truth.
- [x] A4 — Quasi-multisig + Safe comparison — 1-of-N not M-of-N (one `sender_auth`; no threshold bit → M-of-N needs a contract-actor manager); fresh 8130 matches a 1-of-1 Safe, upgraded EOA can't (permanent 7702 root, A2). Docs-only; see FEEDBACK.
- [x] A5 — Scopes & restrictions deep-dive — the scope byte is a 5-bit protocol enum (`SENDER 0x01`, `POLICY 0x02`, `NONCE 0x04`, `SELF_PAYER 0x08`, `SPONSOR_PAYER 0x10`; `0x20/0x40/0x80` spare); `0x00 == admin`. No `SIGNATURE`/`CONFIG` bit — those ride on admin OR a SENDER-without-policy (the gotcha). Sequenced nonces need admin or `SCOPE_NONCE`; else nonce-free-only. Self-pay is the default. Docs-only (source walkthrough, no restricted actor minted on-chain); see FEEDBACK.
- [~] A6 — Policy construction + session keys — A6.1/A6.2/A6.4 done: rules are never stored on chain (account keeps only `manager(20)||commitment(32)` = 52 B, the hash); only `SELF_PAYER` decides whether a key can send self-paid, so `policy|nonce` is sponsored-only, `SENDER` is redundant; enforcement holds on all four attacks (`status 0x0`, no budget consumed) but a doomed SPONSORED call still bills the payer; ~53k extra gas/tx and storing the rules instead would be strictly worse. **A6.3 (recovery) remaining.**
- [ ] A7 — Config privacy — can the controlling signer be hidden?
- [ ] A8 — Attack-surface synthesis (plain 7702 vs upgraded-EOA vs fresh 8130)
- [ ] B1 — Vault UX: legacy vs sponsored batch
- [ ] B2 — Incompatibility gauntlet + matrix
- [ ] (later, unscheduled) — Cross-chain probe (chainId 0, 4337 fallback)

Findings log: [FEEDBACK.md](FEEDBACK.md). npm + node v24 (runs TS natively).
Scripts mint throwaway subjects in-run (Vibenet resets state periodically) and
fund them from a shared funder via `lib/fund.ts` — the faucet is IP-rate-limited
(~8s), so we transfer ETH from a gas-tank EOA (`FUNDER_KEY` in `.env`) instead,
falling back to the faucet if it's unset/drained. One-time setup:
`node scripts/setup-funder.ts` prints a `FUNDER_KEY=…` line for `.env`.

**Environment:** Vibenet devnet (chain id `84538453`, RPC `https://rpc.vibes.base.org`,
hosted payer `https://vibes.base.org/api/vibenet/account/payer`). viem fork:
`viem@github:chunter-cb/viem#feat/eip-8130`. Base mainnet gets 8130 in the Cobalt
upgrade (Sept 2026), so all "Base" experiments run on Vibenet. Skill file with code
patterns: `skill_build-with-viem-eip8130.md`.

---

## Demo A — "EOA grows up": upgrade, rotate, police, compare with Safe

### A1. Upgrade a funded EOA in place — DONE
- Fund a fresh EOA; wrap with `toEoa8130Account` (NOT `newSmartAccount8130`, which
  mints a new CREATE2 address). Two-step: tx1 `account.delegate(impl)` (code →
  `0xef0100…`), tx2 a batched multi-recipient ETH sweep. Address unchanged.
- (The account-change vs calls independence demo that lived here moved to A3.)
- Script: `scripts/a1-upgrade-in-place.ts`.

### A2. Key rotation + root-key attack — DONE
Rotate to new admins, revoke the old key, then attack with the revoked key
(all on-chain; see FEEDBACK):
- **Two-step rotation:** you can't revoke the signing actor in its own tx —
  authorize the new admin, then the new admin revokes the old key.
- **Upgraded-EOA backdoor (CONFIRMED):** the revoked key is blocked on 8130 (0x79
  send *and* config change) but still spends via a legacy tx and 7702-strips 8130 →
  rotation is not final. `scripts/a2-1-eoa-rotation-backdoor.ts`.
- **Adminless impossible:** self-revoke is blocked → the last admin is permanent
  (anti-brick). `scripts/a2-2-adminless-probe.ts`.
- **Fresh-account contrast** (revocation final on a CREATE2 account — no key backs
  the address) was run and logged in FEEDBACK; that result now feeds A4's
  Safe-equivalence subtask (its standalone script wasn't kept).

### A3. Execution & receipt semantics — call phases + account-change independence — DONE
Two independent success domains in one 8130 tx, and why `receipt.status` misleads.
Script: `scripts/a3-call-phases.ts`.
- **Part 1 — call phases (partial commit).** One tx, three ordered phases over
  USDV + ETH: `[approve→transferFrom→removeApproval]`, then `[send ETH + over-transfer
  USDV]` (reverts), then `[transfer USDV]`. Result: `receipt.status 0x0` but
  `phaseStatuses [0x1,0x0,0x0]` — phase 0 COMMITTED (100 USDV moved, stuck), phase 1
  reverted atomically (its valid ETH transfer rolled back with its bad phase-mate),
  phase 2 skipped. Phases partial-commit; `receipt.status` is lossy.
- **Part 2 — account-change independence** (moved from A1). One tx: `delegate` + a
  reverting call. Tx reads FAILED yet the delegation still applied → neither
  `receipt.status` nor `phaseStatuses` tells you whether account changes landed;
  verify by reading code on-chain.
- **Part 3 — the reverse: what happens to the CALLS when the account change FAILS?**
  `scripts/a3-account-change-fails.ts`. Each tx carries BOTH a deliberately-failing
  account change AND a 2-call ETH batch that would succeed on its own. Four config
  failures, recording [change outcome × did the batch run]: (1) `authorizeActor` w/
  stale sequence, (2) `authorizeActor` signed by a non-admin, (3) self-revoke the
  acting admin, (4) `revokeActor` on a nonexistent actor. Maps which failures
  throw-at-send (whole tx dies, calls don't run) vs mine-and-skip (calls run
  `status 0x1`, change no-op'd). **[result: cases 1–4 all THREW AT SEND** — tx
  REJECTED at validation, no receipt, batch never ran; an invalid account change
  kills the whole tx (mirror-asymmetry with calls: calls revert → applied change
  still sticks, A3 P2). Contradicts the skill's *"sequence mismatch = silent no-op"* —
  a stale sequence is a hard `config change sequence mismatch` on fork 467aeee.
  Case 5 (valid-but-redundant re-authorize; does ANY silent-no-op exist?) pending —
  Vibenet funder wedged behind a stuck pending tx.]
- Feeds B2 #8 (receipt semantics) and the open question on per-phase status.

### A4. Quasi-multisig + honest Safe comparison — DONE (docs)

**A4.1 — Quasi-multisig.** gas estimation. 8130 can only do 1-ofN not m of n.

**A4.2 — Safe-equivalence: can 8130 match a 1-of-1 Safe?** 
**Why a 1-of-1 Safe beats a hardware-wallet EOA** — 
  - key rotation (if key compromised)
  - reocvery if key lost
  - policy, spending caps on key
  - No single private key *is* the account** — control is mediated by the contract.
NOTE - your idea of 1-of-1 is safe because no one can look up signing key to safe and compromise is FALSE. There is Safe tx-service `GET /owners/{addr}/safes/`. + dune, nansen etc index all safe events!
- **bare 1-of-1 does NOT stop an *active* key compromise**

**Can 8130 match it?**
- **Upgraded EOA — ❌** (PROVED A2): the original k1 key is a permanent 7702
  root → revocation is not final.
- **Fresh 8130 (CREATE2) — ✅**: no EOA key backs the address, single rotatable
  admin, revocation final, plus `lockCall` + unlock-delay (a native timelock Safe
  lacks). Findability is the same as a Safe.
- **policy / spend caps on the key** — ✅ native (`SessionPolicy`: limits / call-scopes / expiry) on a restricted actor, richer than Safe [A5/A6]; moot on upgraded EOA (root key bypasses it).
- **recovery if key lost** — ❌ not native; build a guardian actor + `lockCall` delay (timelocked) [A6.3]. 1-of-N also = redundancy if you lose one of several keys.
- **add signer / passkey** — ✅ native (`key.p256` / `key.webAuthn`), no module.
- **raise threshold (m-of-n)** — ❌ 1-of-N only; needs a contract-actor manager [A4.1].

### A5. Scopes & restrictions deep-dive
Authorize restricted (non-admin) keys and map what each scope can/can't do — a
small truth-table: `sender` vs `sender|nonce`, plus an `expiry`. Show the real
restriction axes (ordered-nonce confinement via `SCOPE_NONCE`, expiry) and surface
the gotcha that a plain `sender` key with no policy can STILL reconfigure the
account (config rights ride on admin OR sender-without-policy). Deliverable: a
scope → capability table. Feeds A8 and dapp guidance.

### A6. Policy construction + session keys — A6.1/A6.2/A6.4 DONE

Session keys are a restricted actor whose every call is forced through a policy
manager. Setup deploys NOTHING: `PolicyManager` + `SessionPolicy` are already on
chain, and authorizing is ONE signed change carrying TWO actors — the manager as a
`trustedExecutor` (scope SENDER, proves itself by `msg.sender`, not a signature)
and the key itself (scope POLICY, + policy). Scripts:
`a6-1-four-diff-policies-on-one-account.ts`, `a6-1-actor-lookup.ts`,
`a6-1-who-pays-and-nonces.ts`, `a6-1-nonce-channels-and-signers.ts`,
`a6-2-sponsorship-and-griefing.ts`, `account-dump.ts`,
`policy-gas-model.ts`.

**A6.1 — Wire format & scopes — DONE.**
- The account stores only `policyData = manager(20) || commitment(32)` (52 B);
  the rule set is NEVER on chain, only its hash. Full actor record is 32 B
  (`authenticator||scope||expiry||reserved`), 84 B with a policy.
- viem's offline `commitmentOf` == the deployed manager's, byte-for-byte.
  `salt` gives identical rules a distinct identity (and a separate budget).
- **Scope: only `SELF_PAYER` decides accept vs reject.** `policy|nonce` (what the
  skill file recommends) CANNOT send self-paid — but it isn't broken, it's
  *sponsored-only*. `SENDER` is silently redundant; `NONCE` only picks ordered vs
  nonce-free. `policyType` is vestigial — presence is the `SCOPE_POLICY` bit.
- **`actorId` = the ACTOR's own address**, left-aligned (so k1 actors leak the
  signer address — feeds A7). Config is keyed `(account, actorId)` in
  AccountConfiguration.
- **No enumeration**: nothing lists an account's actors. But both event topics are
  indexed, so account→actors, actor→accounts, and a full changelog all reconstruct
  from `ActorAuthorized`/`ActorRevoked` logs.
- **The account pays for everything** — its own `account.change` included. The
  signing key is never the sender and never pays. `nonceKey` is a CHANNEL id, not
  a nonce; channels are independent (apparent cross-talk was stale RPC reads).

**A6.2 — DeFi policy + griefing — DONE.** ≤100 USDV/week, `transfer`-only on USDV,
one allowlisted recipient, 7-day expiry.
- **Enforcement holds.** Wrong recipient / wrong selector / over-limit / bypassing
  the manager all mine `status 0x0`, move nothing, and consume no budget. Three
  independent layers: protocol forces the target to the manager, manager checks the
  rules hash to the signed commitment, policy evaluates the action.
- **Sponsored griefing is real**: a doomed sponsored call still mines and the PAYER
  pays (0.000129 ETH; account 0). Policy is checked after the payer commits.
- Footguns: spend is keyed by COMMITMENT so two keys sharing rules share one
  budget; the window is TUMBLING, so 100/week permits ~200 across a boundary.

**A6.4 — Gas economics — DONE, and it vindicates the design.** A session key costs
~53k extra gas steady-state (93,580 vs 40,619) plus 1,124 B calldata vs 68.
Decomposed: 5,916 calldata + 17,608 one-time cold SSTORE + ~44k call chain.
We modelled the obvious fix and it LOSES: storing the rules costs 35,700 gas/tx
(17 cold SLOADs @2,100/word) vs 2,932 to re-send them — recurring, so it never
pays back. Still open: 481 of 544 config bytes are ABI padding, a merkle root
would make big allowlists O(log n), and on an L2 the L1 data fee could flip the
trade above ~12x. (Earlier "break-even at ~57 txs" was wrong — it compared a
one-time cost against a recurring one.)

Also settled here: the **failure taxonomy** — rejected-at-validation (throws, no
receipt, no gas) vs mined-`0x0` (reverted, gas spent) vs mined-`0x1`-but-lying
(A3 phases; account changes apply independently of status) vs silently dropped (a
Vibenet bug that imitates the first). `receipt.status` alone is never sufficient.
Feeds B2 #8.

**A6.3 — Recovery (design/paper, fully unblocked).** No native social recovery.
Building blocks: guardian actor + `lockCall`/`initiateUnlockCall` (unlockDelay ≥ 1).
The dilemma to write up: a guardian able to authorize a new admin (= config change;
per A5 that means admin or SENDER-without-policy) can also TAKE the account — the
timelock is a challenge window, not a fix. Compare vs Safe recovery modules; note
per A2 it's all moot on an upgraded EOA (permanent 7702 root).

### A7. Config privacy — can the controlling signer be hidden?
On-chain, each actor exposes only `actorId` (32 bytes) + `authenticator` + scope
(+ `policyData`). Question: can we run an account whose controlling key is NOT
recoverable from public config?
- secp256k1 (`key.k1`): `actorId == pad(address)` → the address is public, so the
  signer identity leaks. Cannot hide.
- P-256 / WebAuthn (`key.p256` / `key.webAuthn`): is the raw public key written to
  config, or only a hash/derived id? (A2 hinted the P-256 `actorId` is a derived
  32-byte id, not the raw pubkey — promising.) If so, the signer is pseudonymous
  until it first signs.
- Test both a fresh `newSmartAccount8130` and an upgraded EOA. Deliverable: what
  leaks per authenticator type; whether "key-holder anonymity" is achievable at all.

### A8. Attack-surface synthesis (plain 7702 vs upgraded-EOA vs fresh 8130)
this has to be assessed for both upgrading an EOA to 8130 vs creating a new one with 2 signers.
Mark each vector mitigated / partial / not-addressed across the three shapes:
- **Raw-key re-delegation** — the address's secp256k1 key signs a fresh type-4
  authorization, re-pointing code away from the 8130 impl (A2 PROVED this).
- **Malicious / buggy implementation** — delegated code runs in the account's own
  storage; impl rug or upgrade.
- **Storage-collision / re-init** — a second delegation or init overwriting actor config.
- **Sponsored-init front-running** — someone lands the create/delegate first, or griefs via the payer.
- **Cross-chain replay** — a `chainId 0` actor change / 7702 auth replayed onto a chain where the account is still bare.
- **Sweeper bots** — the classic 7702 "delegate + drain in one bundle" hazard.
- **Allowance residue** — pre-upgrade token approvals still live post-upgrade.
Columns: `plain 7702` · `8130-upgraded EOA` · `fresh 8130 CREATE2 account`.
Deliverable: the table + one-paragraph explanation per non-trivial cell, as the
security section of the Base feedback (synthesizes A2 + A4).

---

## Demo B — App compatibility: what it takes, and what BREAKS

### B1. Happy path: make a normal app 8130-native
- Small Vault contract (deposit/withdraw ERC-20) + test ERC-20. Hypothesis:
  ZERO contract changes needed (account is just `msg.sender`).
- Frontend/script with side-by-side flows:
  - Legacy: approve tx → deposit tx, gas paid twice, lingering allowance.
  - 8130: ONE sponsored atomic batch: `approve(exact) → deposit → revoke` —
    zero ETH needed, no residual allowance. Note: batching largely obsoletes
    EIP-2612 permit.
  - Bonus: "allowance hygiene" — batch-revoke all outstanding approvals, sponsored.

### B2. Incompatibility gauntlet ⭐ the feedback artifact
`CompatGauntlet.sol` — one function per suspect pattern; run each against every
account state × tx mode; output a pass/fail matrix.

Patterns (rows):
1. `require(tx.origin == msg.sender)` — classic EOA/flash-loan gate
2. `require(msg.sender.code.length == 0)` — extcodesize gate (OZ `isContract`)
3. `tx.origin`-based *authorization* (`require(tx.origin == owner)`)
4. `ecrecover`-based verification: EIP-2612 permit signed by (a) current key,
   (b) ROTATED-OUT key ← does the revoked key still produce valid permits?
   (c) EIP-1271 path — does the 8130 impl implement `isValidSignature`?
5. `payable(msg.sender).transfer(...)` — 2300-gas stipend refund to an account
   with delegated code / receive hook
6. One-action-per-tx assumptions (commit–reveal in same batch; "only one call
   per block" guards) vs atomic batching
7. Account-nonce assumptions (contracts/indexers reading `getNonce`) vs
   parallel 2D nonces
8. Receipt semantics: 8130 phases — does `receipt.status` alone mislead
   indexers/explorers when one phase reverts? (`allPhasesSucceeded` vs status)

Account states / tx modes (columns):
- plain EOA (control)
- upgraded EOA, implicit actor, NO code installed
- upgraded EOA, delegated (code = 0xef0100…)
- upgraded EOA after key rotation
- fresh CREATE2 smart account
- each of the above × self-paid vs SPONSORED (payer co-sign)
- 4337-fallback mode on a non-8130 chain (Base Sepolia)

Deliverable: markdown matrix + one-paragraph explanation per failing cell,
suitable to hand to the Base team / turn into dapp-developer guidance.

---

## Later (unscheduled)

### Cross-chain probe (chainId 0, 4337 fallback)
Not placed in the current ordering — slot it where you like.
- Sign an actor change against `chainId 0` (multichain sequence); apply on Vibenet.
- Use same address on Base Sepolia via raw EOA + the 4337
  `BackwardsCompatible4337Account` fallback (`register8130Chains`); document the seam:
  what works, what silently differs.

## Open questions to answer empirically
- What is `tx.origin` in a native 8130 tx? In a payer-sponsored one?
- ✓ Can the rotated-out raw key still act via legacy tx / fresh 7702? YES — A2:
  legacy spends + 7702 strips 8130 on an upgraded EOA; impossible on a fresh CREATE2.
- ✓ Revoking the EOA actor is a TWO-step change (new admin revokes old); the
  signing actor can't revoke itself. Done on an already-delegated EOA.
- Does the reference impl expose EIP-1271 `isValidSignature` wired to actor config?
- Do Vibenet explorer/receipts surface per-phase status?
