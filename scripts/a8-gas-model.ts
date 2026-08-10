/**
 * A8 — gas model: is re-sending the policy every tx actually worse than storing it?
 *
 * Reference design ships the FULL rule set in calldata on every session-key tx.
 * The obvious "fix" is to store it once in the PolicyManager and reference it by
 * hash. This works out the arithmetic for both, for a 1-recipient and a
 * 50-recipient policy, using real encoded sizes (offline — no chain needed).
 *
 * EVM cost constants:
 *   calldata zero byte      4 gas      (EIP-2028)
 *   calldata non-zero byte 16 gas
 *   SSTORE 0 -> non-zero   20,000 gas  (SSTORE_SET) + 2,100 cold slot access
 *   SLOAD cold              2,100 gas  (EIP-2929) per DISTINCT slot, per tx
 *   keccak256               30 + 6 per word
 */
import { encodeFunctionData, parseAbi, size, type Address, type Hex } from "viem";
import { defineSessionPolicy, encodeSessionPolicyConfig } from "viem/experimental/eip8130";
import { USDV } from "../lib/chain.ts";
import { deployment } from "../lib/deployment.ts";

const CD_ZERO = 4, CD_NONZERO = 16;
const SSTORE_SET = 20_000, COLD_SLOT = 2_100, COLD_SLOAD = 2_100;
const TRANSFER = "0xa9059cbb" as Hex;
const ALLOWED = "0x000000000000000000000000000000000000bEEF";
const addr = (i: number): Address => `0x${i.toString(16).padStart(40, "0")}` as Address;
const erc20 = parseAbi(["function transfer(address,uint256) returns (bool)"]);

const bytes = (h: Hex) => { const z = (h.slice(2).match(/.{2}/g) ?? []).filter((b) => b === "00").length; return { total: size(h), zero: z, nonzero: size(h) - z }; };
const cdGas = (h: Hex) => { const b = bytes(h); return b.zero * CD_ZERO + b.nonzero * CD_NONZERO; };
const words = (n: number) => Math.ceil(n / 32);
const fmt = (n: number) => n.toLocaleString("en-US");

const transferData = encodeFunctionData({ abi: erc20, functionName: "transfer", args: [ALLOWED, 1_000_000n] });

function analyse(label: string, recipients: Address[]) {
  const policyConfig = encodeSessionPolicyConfig({
    tokenLimits: [{ token: USDV, limit: 100_000_000n, period: 604_800n }],
    callScopes: [{ target: USDV, selectorRules: [{ selector: TRANSFER, recipients }] }],
  });
  const session = defineSessionPolicy({
    account: "0x1111111111111111111111111111111111111111",
    policy: deployment.policies.sessionPolicy, manager: deployment.policies.manager,
    policyConfig, validUntil: 1_790_000_000n,
  });
  const execCall = session.executeCall({ target: USDV, value: 0n, data: transferData });

  const cfgB = bytes(policyConfig), execB = bytes(execCall.data), directB = bytes(transferData);
  const cfgGas = cdGas(policyConfig), execGas = cdGas(execCall.data), directGas = cdGas(transferData);
  // wrapper = the execute() envelope minus the embedded config
  const wrapGas = execGas - cfgGas;
  const cfgWords = words(cfgB.total);

  console.log(`\n${"=".repeat(74)}\n${label}\n${"=".repeat(74)}`);
  console.log(`policyConfig : ${cfgB.total} B  (${cfgB.zero} zero, ${cfgB.nonzero} non-zero) = ${words(cfgB.total)} words`);
  console.log(`execute()    : ${execB.total} B  (${execB.zero} zero, ${execB.nonzero} non-zero)`);
  console.log(`direct call  : ${directB.total} B  (${directB.zero} zero, ${directB.nonzero} non-zero)`);

  console.log(`\n-- calldata gas (zero*4 + nonzero*16) --`);
  console.log(`  direct transfer      : ${directB.zero}*4 + ${directB.nonzero}*16 = ${fmt(directGas)}`);
  console.log(`  session-key execute()  : ${execB.zero}*4 + ${execB.nonzero}*16 = ${fmt(execGas)}`);
  console.log(`     of which the config : ${cfgB.zero}*4 + ${cfgB.nonzero}*16 = ${fmt(cfgGas)}`);
  console.log(`     of which the wrapper: ${fmt(wrapGas)}`);
  console.log(`  overhead vs direct     : ${fmt(execGas - directGas)}`);

  console.log(`\n-- OPTION A: re-send the config every tx (the reference design) --`);
  console.log(`  one-time  : 0`);
  console.log(`  every tx  : ${fmt(cfgGas)} gas of calldata for the rules`);

  console.log(`\n-- OPTION B: store the config once in the manager, reference by hash --`);
  const storeCost = cfgWords * (SSTORE_SET + COLD_SLOT) + cfgGas;
  const readCost = cfgWords * COLD_SLOAD;
  console.log(`  one-time  : ${cfgWords} words * (${fmt(SSTORE_SET)} SSTORE_SET + ${fmt(COLD_SLOT)} cold) + ${fmt(cfgGas)} calldata = ${fmt(storeCost)}`);
  console.log(`  every tx  : ${cfgWords} cold SLOADs * ${fmt(COLD_SLOAD)} = ${fmt(readCost)} gas`);

  console.log(`\n-- VERDICT (pure execution gas) --`);
  const perTxDelta = readCost - cfgGas;
  if (perTxDelta > 0) {
    console.log(`  Storing costs ${fmt(perTxDelta)} MORE per tx than re-sending (${fmt(readCost)} vs ${fmt(cfgGas)}).`);
    console.log(`  -> storage NEVER pays back. Re-sending wins at every tx count.`);
  } else {
    console.log(`  Storing saves ${fmt(-perTxDelta)} per tx; break-even at ${Math.ceil(storeCost / -perTxDelta)} txs.`);
  }

  // On an L2, calldata also carries an L1 data fee. Let r = cost of 1 unit of
  // calldata gas relative to 1 unit of L2 execution gas. Storage wins once
  // cfgGas * r > readCost.
  const r = readCost / cfgGas;
  console.log(`\n-- L2 CAVEAT --`);
  console.log(`  Calldata additionally carries an L1 data fee; execution gas does not.`);
  console.log(`  Storing becomes cheaper once calldata effectively costs >${r.toFixed(1)}x`);
  console.log(`  L2 execution gas. On Base that ratio is routinely far above ${r.toFixed(0)}x.`);

  // Merkle variant: send one leaf + proof instead of the whole recipient list.
  if (recipients.length > 1) {
    const depth = Math.ceil(Math.log2(recipients.length));
    const proofBytes = 32 /* leaf */ + depth * 32;
    const slimCfg = encodeSessionPolicyConfig({
      tokenLimits: [{ token: USDV, limit: 100_000_000n, period: 604_800n }],
      callScopes: [{ target: USDV, selectorRules: [{ selector: TRANSFER, recipients: [ALLOWED] }] }],
    });
    const merkleCfgGas = cdGas(slimCfg) + proofBytes * CD_NONZERO; // proof hashes are ~all non-zero
    const keccakGas = depth * (30 + 6 * 2);
    console.log(`\n-- OPTION C: merkle allowlist (root in the config, leaf+proof in calldata) --`);
    console.log(`  depth ceil(log2(${recipients.length})) = ${depth}; leaf+proof = ${proofBytes} B`);
    console.log(`  every tx  : ~${fmt(merkleCfgGas)} calldata + ~${fmt(keccakGas)} keccak = ~${fmt(merkleCfgGas + keccakGas)}`);
    console.log(`  vs ${fmt(cfgGas)} re-sending the full list -> saves ~${fmt(cfgGas - merkleCfgGas - keccakGas)} per tx`);
  }
}

analyse("CASE 1 — 100 USDV/week, transfer-only, ONE allowlisted recipient", [ALLOWED]);
analyse("CASE 2 — same, but FIFTY allowlisted recipients", [ALLOWED, ...Array.from({ length: 49 }, (_, i) => addr(i + 1))]);
