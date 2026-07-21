# EIP-8130 POC Plan

Goal: learn EIP-8130 (native AA) hands-on via Base Vibenet and produce concrete
feedback for the Base team. Two demos + a written feedback doc.

## Status

> Currently in: **PAUSED — repo cleaned & presentable; next task starts only on Rahul's explicit go**
> Native 0x79 path BLOCKED devnet-side (Vibenet rejects AA_TX_TYPE) — see FEEDBACK.md.
> A background probe monitors for re-enablement.
> Vibenet currently rejects AA_TX_TYPE at RPC + payer ("can't process AA_TX_TYPE
> yet"); chain incarnation ~1 day old. Legacy + EIP-7702 type-4 txs work.
> A probe monitor is watching for re-enablement. EOA_MAIN (.env) is funded and
> 7702-delegated to DefaultAccount.

- [x] 0 — Scaffold + smoke test (npm + viem fork + foundry + Vibenet) — done;
      smoke correctly fails at broadcast until devnet re-enables 0x79
- [ ] A1 — Upgrade funded EOA in place
- [ ] A2 — Key rotation + root-key attack ⭐
- [ ] B2 — Incompatibility gauntlet + matrix ⭐
- [ ] A3 — Quasi-multi-sig + Safe desk comparison
- [ ] A4 — DeFi session-key policies + griefing test
- [ ] B1 — Vault UX: legacy vs sponsored batch
- [ ] A5 — Cross-chain probe (chainId 0, 4337 fallback)

Findings log: [FEEDBACK.md](FEEDBACK.md). Package manager: npm (no bun/yarn on
this machine); node v24 runs TS natively.

**Environment:** Vibenet devnet (chain id `84538453`, RPC `https://rpc.vibes.base.org`,
hosted payer `https://vibes.base.org/api/vibenet/account/payer`). viem fork:
`viem@github:chunter-cb/viem#feat/eip-8130`. Base mainnet gets 8130 in the
Cobalt upgrade (Sept 2026), so all "Base" experiments run on Vibenet.
Skill file with code patterns: `build-with-viem-eip8130.md`.

---

## Demo A — "EOA grows up": upgrade in place, rotate, police, compare with Safe

### A1. Upgrade a funded EOA in place
- Fund a fresh EOA on Vibenet; wrap with `toEoa8130Account` (NOT `newSmartAccount8130`,
  which mints a new CREATE2 address).
- First tx: `account.delegate(impl)` in `accountChanges` + a batched multi-recipient
  ETH sweep to plain EOAs in `calls`.
- Verify: address unchanged, funds intact, batch atomic, `allPhasesSucceeded`.
- Record: gas, receipt shape, code at address after delegation (expect `0xef0100…`).

### A2. Key rotation + the root-key question ⭐ most valuable experiment
- Authorize new k1 owner + a P-256 actor; atomically revoke the implicit EOA actor
  (read live `getConfigSequence8130`; confirm via `getActorConfig8130` / `isActor8130`).
- Then attack our own account with the ORIGINAL raw key:
  1. legacy (type-0/2) tx signed by the old key — does the node accept it?
  2. fresh EIP-7702 authorization signed by the old key to re-delegate away
     from the 8130 impl — does the protocol allow the rotated-out key to
     reclaim the account?
- Whatever happens is a headline finding: if either works, "key rotation"
  has a permanent backdoor on upgraded EOAs.

### A3. Quasi-multi-sig; honest Safe comparison
- Two admin actors, raw-key actor revoked. Document: this is 1-of-N owners,
  NOT M-of-N — no native threshold; would need a custom policy manager.
- Sketch what a threshold policy manager would require.
- Safe pro/con table from measured facts: gas per op, setup cost, per-chain
  upgrade semantics (8130 EOA-upgrade is per-chain; old key rules untouched
  chains — Safe threshold applies wherever deployed), recovery story, tooling.

### A4. DeFi security policies (session keys via audited PolicyManager)
- `defineSessionPolicy`: trading key ≤100 USDC/week, call scopes pinned to
  contract+selector, recipient allowlist; register PolicyManager (SENDER) +
  session key (POLICY|NONCE) in one signed change.
- Expiring key (expiry timestamp).
- Griefing test: deliberately exceed the spend limit → confirm on-chain rejection.

### A5. Cross-chain probe
- Sign an actor change against `chainId 0` (multichain sequence); apply on Vibenet.
- Use same address on Base Sepolia via raw EOA + the 4337
  `BackwardsCompatible4337Account` fallback (`register8130Chains`); document the seam:
  what works, what silently differs.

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

## Execution order
1. Scaffold repo (bun, viem fork, Vibenet chain config, .env for keys) + smoke
   test: create + sponsored send (skill-file happy path).
2. A1 → A2 (root-key question first — everything else builds on it).
3. B2 gauntlet contract + matrix runner (cheap once scaffolding exists; can
   interleave with A3–A4 while waiting on devnet quirks).
4. A3 → A4 → B1 → A5.
5. FEEDBACK.md for the Base team: findings log kept as we go, not written at the end.

## Open questions to answer empirically
- What is `tx.origin` in a native 8130 tx? In a payer-sponsored one?
- Can the rotated-out raw key still act via legacy tx / fresh 7702 authorization?
- Does revoking the implicit EOA actor require code delegation first?
- Does the reference impl expose EIP-1271 `isValidSignature` wired to actor config?
- Do Vibenet explorer/receipts surface per-phase status?
