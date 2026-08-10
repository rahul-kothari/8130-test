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
- [ ] A6 — Policy construction + session keys. **A6.1 DONE** (wire format, scope
  matrix, actor lookup). **A6.2 DONE** (DeFi policy, enforcement, gas, sponsored
  griefing). Remaining, in this order:
  1. **Read + understand the A6.2 scripts** (Rahul) → then decide which to keep/merge.
  2. **A6.4** — the two tabled write-ups (gas economics; failure taxonomy).
  3. **A6.3** — recovery (design/paper).
  4. **Fix FEEDBACK.md** — consolidate + tidy the A6 findings.
  *(The 2026-07-30 blocker — node enshrining a codeless `ACCOUNT_CONFIG_ADDRESS` —
  was fixed by Base on their next deploy; config ops verified working again.
  `lib/deployment.ts` reads the live map and still refuses to run on a mismatch.)*
- [ ] A7 — Config privacy — can the controlling signer be hidden?
- [ ] A8 — Custom PolicyManager / policy contracts to cut the per-tx gas tax
- [ ] A9 — Attack-surface synthesis (plain 7702 vs upgraded-EOA vs fresh 8130)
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
scope → capability table. Feeds A9 and dapp guidance.

### A6. Policy construction + session keys

Split into a **read-only track (runnable NOW)** — the policy contracts ARE deployed
and their gating views are `pure`/`view`, so decision logic is testable via
`eth_call` — and a **deferred track** (anything needing `authorizeActor`, blocked
on the node/contract mismatch).

**A6.1 — Policy construction + wire deep-dive.** `encodeSessionPolicyConfig`
→ `defineSessionPolicy` (commitment) → `authorizeActor({ scope: policy, policy })`.
Read-only increments:
1. Commitment cross-check + wire sizes: viem's offline `commitmentOf` vs the
   deployed manager's, across small/medium/large configs; show `policyData =
   manager(20) || commitment(32)` = 52 B constant while `policyConfig` grows;
   measure session-key `executeCall` calldata vs a direct call (feeds the gas
   question below). Script: `scripts/a6-1-policy-wire.ts`.
2. Scope contradiction: skill says session key = `POLICY|NONCE` "NOT sender";
   viem's own `defineSessionPolicy` example says `sender` + policy. Which is safe
   (per A5, SENDER-without-policy can reconfigure the account)? Also: does
   `trustedExecutorAuthenticator` (`0xbe114b…`, not in /contracts) have code?
3. `policyType` contradiction: `defineSessionPolicy` takes/returns `policyType`,
   but the config ABI comment says policy presence IS the `SCOPE_POLICY` bit and
   there is no policyType field. Resolve from source; feedback either way.
Deferred: read back `getPolicyManager` / `getPolicyCommitment` / `getActorConfig`
on a real authorized policy actor (84 B actorData).

**A6.2 — DeFi session-key policies + griefing test.** Builds on A6.1.
- Policy: trading key ≤100 USDV/week, call scope pinned to (USDV, `transfer`),
  recipient allowlist, expiry.
- NOW (read-only): truth-table the deployed `SessionPolicy` gating views —
  `isTargetAllowed` / `getSelectorRule` / `isRecipientAllowed` / `getTokenLimit` /
  `getCurrentSpend` — allowed vs denied target/selector/recipient, limit set/unset.
- Deferred (needs authorizeActor):
  - **Gas cost of a policy [Rahul]:** does a policy cost extra on EVERY tx, and is
    the extra constant regardless of policy content? Hypothesis from source:
    constant execution floor (extra hop account→manager→executeBatch + commitment
    recompute + spend SSTORE) + linear calldata cost (full config in every tx —
    dominant on an L2). Size half measured in A6.1 inc 1; gas half here.
  - Griefing: exceed the spend limit → revert or SKIP? (`ExecutionSkipped` event
    exists — skip semantics would rhyme with A3's lossy receipts.)
  - **Spend-keyed-by-commitment footguns:** `getCurrentSpend(commitment, limit)` —
    (a) two actors sharing a commitment share one budget? (b) revoke + re-authorize
    the same commitment resumes with budget already spent (key rotation inherits
    spend unless the salt changes)?
  - **Tumbling vs rolling window:** `PeriodUsage{start,end,spend}` looks tumbling —
    100/week may permit ~200 across a period boundary.
  - **Sponsored griefing:** payer sponsors a session-key tx the policy rejects —
    who pays the gas? (economic attack on payers).

**A6.4 — Tabled discussions.** All measurements below are DONE; the scripts that
produced them (`a6-2-session-key.ts`, `a6-2-gas-decomp.ts`) have been deleted, so
this section is now the record. **Delete this content once we've had the
discussion.**

*(i) Gas economics of a policy.* Same 1-USDV transfer, measured:

| | gas | calldata |
|---|---|---|
| admin sends directly (no policy) | 40,619 | 68 B (380 gas) |
| session key, 1st spend (cold slot) | 111,188 | 1,124 B (6,296 gas) |
| session key, later spends (warm) | 93,580 | 1,124 B |
| session key, 50-addr allowlist, cold | 125,754 | 2,692 B (13,156 gas) |

Decomposition: total overhead 70,569 = **5,916 calldata** + **17,608 one-time
cold-slot SSTORE** (0→nonzero on the spend counter) + **~44k call chain**
(account→manager→policy→back into account→token, plus ABI-decoding the rules and
recomputing the commitment). Steady state is **52,961 gas extra on every tx** —
a 2.3x multiplier. Authorizing costs 151,936 once (manager + 1 key).
Size scaling: 1,568 extra rule bytes = 14,566 gas, of which only 6,860 is
calldata → **~297 gas per allowlisted recipient, per transaction, forever**.
Discussion owed: when is a session key worth 2.3x, what policy shapes are
affordable, and whether Base should ship a merkle-proof policy variant so large
allowlists send one leaf + proof instead of the whole list.

*(ii) Enforcement: what the policy actually refuses, and how.* Policy was
≤100 USDV/week, `transfer` only on USDV, one allowlisted recipient:

| attempt | outcome |
|---|---|
| transfer to the allowlisted recipient | `status 0x1`, 10 USDV moved, `PolicyExecuted` emitted, spend counter → 10 USDV |
| **recipient NOT on the allowlist** | `status 0x0`, nothing moved, **no manager event**, spend counter untouched |
| **wrong selector** (`approve` instead of `transfer`) | `status 0x0`, nothing moved, no event |
| **over the weekly limit** (95 more on top of 10) | `status 0x0`, nothing moved, spend stays 10 USDV |
| **bypass**: call the token directly, skipping the manager | `status 0x0` at ~30k gas, 3/3 attempts |

Key points for the discussion: violations **revert, they do not silently skip**
(I expected skip — an `ExecutionSkipped` event exists in the manager ABI but is
unused on the single-`execute` path); a rejected attempt **does not consume
budget**; and a "different allowlist" is simply a different rule set → different
commitment → the account would have to authorize it separately, so there is no
way for a key to reach an allowlist it wasn't granted.

*(iii) Failure taxonomy: dropped vs reverted vs mined-but-lying.* Four outcomes
across A3 + A6: (1) **rejected at validation** — throws at send, no hash, no
receipt (scope violations, bad account changes); (2) **mined `status 0x0`** —
policy violations, bypass, ordinary reverts; (3) **mined `status 0x1` but
misleading** — A3's partial-commit phases, and account changes applying
independently of `status` entirely; (4) **silently dropped** — a Vibenet bug, not
semantics, which imitated (1) twice and cost me two wrong conclusions.
Discussion owed: what an integrator must actually check to know what happened,
and why `receipt.status` alone is never sufficient. Feeds B2 #8.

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

### A8. Custom PolicyManager / policy contracts to cut the per-tx gas tax

A6.4(i) showed the reference design costs **52,961 extra gas on EVERY session-key
tx, forever** (2.3x a direct call), of which ~5,916 is calldata that scales with
rule-set size (~297 gas per allowlisted recipient, per tx). The cause is
architectural, not a bug: the reference `PolicyManager` + `SessionPolicy` store
nothing and re-transmit + re-hash the whole rule set on every use. Nothing stops
us deploying our own — `policyData` is `manager(20) || commitment(32)`, so the
manager address is per-actor and fully swappable.

Goal: build alternatives, measure them against the reference, and hand Base a
concrete "here's what it could cost instead" table.

**Modelled arithmetic (`scripts/a8-gas-model.ts`, offline).** This CORRECTS the
A6.4 guess that storing the config would break even after ~57 txs — that estimate
counted the one-time SSTORE but forgot the RECURRING cold-SLOAD cost:

| | 1 recipient (544 B, 17 words) | 50 recipients (2112 B, 66 words) |
|---|---|---|
| re-send config, per tx | **2,932** gas calldata | **9,792** gas calldata |
| store once | 378,632 gas | 1,468,392 gas |
| …then read, per tx | **35,700** (17 cold SLOADs) | **138,600** (66 cold SLOADs) |

So on pure execution gas, **storing is 12–14x WORSE per transaction and never
pays back** — cold SLOAD (2,100/word) dwarfs calldata (~172/word at this zero
density). The reference design's "store nothing, re-send everything" is the
right call on execution gas alone.

It only flips on an L2, where calldata carries an L1 data fee that execution gas
doesn't. Storing wins once calldata effectively costs >12.2x (case 1) / >14.2x
(case 2) L2 execution gas — a ratio Base routinely exceeds. **This is why the
Base Sepolia re-measurement is the prerequisite, not a nicety: it decides which
direction the whole task goes.**

Candidates, best effort/benefit first:
1. **Slimmer encoding.** 481 of 544 B are zeros — ABI offsets and length words
   wrapping ~63 B of real information. A packed encoding cuts calldata several-fold,
   helps under BOTH cost models, and gives up nothing on security. Start here.
2. **Merkle-proof allowlist.** Root in the config, leaf+proof in calldata. Modelled
   at ~6,768 vs 9,792 gas per tx for 50 recipients (~3,024 saved), and the gap
   widens as the list grows — O(log n) vs O(n). Worth it above ~20 recipients;
   below that the fixed proof overhead eats the gain.
3. **Fewer hops.** ~44k of the overhead is the account→manager→policy→account
   chain. Can one contract be both manager and policy? Must the trusted-executor
   callback be a separate hop? Biggest single line item, least explored.
4. **Stored-config manager.** ONLY worth building if the Base Sepolia L1-fee
   measurement shows the ratio above ~12x. Deprioritised until then.

Deliverable: a measured comparison table (gas + calldata, cold and steady-state)
vs the reference, plus the security review of what each shortcut gives up.
Needs a foundry project (`foundry.toml` exists, `contracts/` does not yet).
Prereq: re-measure the reference on Base Sepolia for realistic L1 data fees —
Vibenet's aren't meaningful, and on an OP-stack chain the L1 fee likely dominates.

### A9. Attack-surface synthesis (plain 7702 vs upgraded-EOA vs fresh 8130)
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
