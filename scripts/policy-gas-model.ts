/**
 * Where do the byte counts come from? Calldata is priced per BYTE:
 * zero byte = 4 gas, non-zero byte = 16 gas (EIP-2028). So the only thing that
 * matters is how many of the bytes are literally 0x00.
 *
 * This walks the actual encoded bytes word by word and counts them, so every
 * number is visible rather than asserted. It also re-runs the count with
 * REALISTIC addresses, because our test fixtures (0x...bEEF, 0x...0001) are
 * almost entirely zeros and therefore understate real calldata cost.
 */
import { encodeFunctionData, parseAbi, size, type Address, type Hex } from "viem";
import { defineSessionPolicy, encodeSessionPolicyConfig } from "viem/experimental/eip8130";
import { USDV } from "../lib/chain.ts";
import { deployment } from "../lib/deployment.ts";

const TRANSFER = "0xa9059cbb" as Hex;
const erc20 = parseAbi(["function transfer(address,uint256) returns (bool)"]);
const nz = (h: Hex) => (h.slice(2).match(/.{2}/g) ?? []).filter((b) => b !== "00").length;
const zero = (h: Hex) => size(h) - nz(h);
const gas = (h: Hex) => zero(h) * 4 + nz(h) * 16;
const fmt = (n: number) => n.toLocaleString("en-US");

// vanity fixtures we used in the experiments (mostly zero bytes)
const FAKE_ALLOWED = "0x000000000000000000000000000000000000bEEF" as Address;
const fakeAddr = (i: number): Address => `0x${i.toString(16).padStart(40, "0")}` as Address;
// realistic-looking addresses (~20 non-zero bytes each)
const realAddr = (i: number): Address =>
  `0x${Array.from({ length: 20 }, (_, j) => (((i * 37 + j * 91 + 13) % 255) + 1).toString(16).padStart(2, "0")).join("")}` as Address;

console.log("=== 1. THE DIRECT TRANSFER (68 bytes) — where does '9 non-zero' come from? ===");
const direct = encodeFunctionData({ abi: erc20, functionName: "transfer", args: [FAKE_ALLOWED, 1_000_000n] });
const parts: [string, Hex][] = [
  ["selector transfer()", direct.slice(0, 10) as Hex],
  ["arg0 recipient (padded to 32B)", `0x${direct.slice(10, 74)}` as Hex],
  ["arg1 amount    (padded to 32B)", `0x${direct.slice(74, 138)}` as Hex],
];
for (const [label, part] of parts)
  console.log(`  ${label.padEnd(32)} ${part}\n${" ".repeat(34)}${size(part)} B = ${zero(part)} zero + ${nz(part)} non-zero`);
console.log(`  TOTAL: ${size(direct)} B = ${zero(direct)} zero + ${nz(direct)} non-zero -> ${zero(direct)}*4 + ${nz(direct)}*16 = ${fmt(gas(direct))} gas`);
console.log(`  ^ the 9 non-zero = 4 (selector) + 2 ("beef") + 3 (0x0f4240 = 1,000,000)`);

console.log("\n=== 2. THE 544-BYTE CONFIG — where does '63 non-zero' come from? ===");
const cfg = encodeSessionPolicyConfig({
  tokenLimits: [{ token: USDV, limit: 100_000_000n, period: 604_800n }],
  callScopes: [{ target: USDV, selectorRules: [{ selector: TRANSFER, recipients: [FAKE_ALLOWED] }] }],
});
const wordsOf = (h: Hex) => (h.slice(2).match(/.{64}/g) ?? []).map((w) => `0x${w}` as Hex);
let running = 0;
const meaning = ["offset->tuple", "offset->tokenLimits", "offset->callScopes", "tokenLimits.length", "token addr", "limit 100e6", "period 604800", "callScopes.length", "offset->callScopes[0]", "target addr", "offset->selectorRules", "selectorRules.length", "offset->rule[0]", "selector (left-aligned)", "offset->recipients", "recipients.length", "recipient addr"];
wordsOf(cfg).forEach((w, i) => {
  running += nz(w);
  console.log(`  [${String(i).padStart(2)}] ${w.slice(2)}  nz=${String(nz(w)).padStart(2)}  running=${String(running).padStart(2)}  ${meaning[i] ?? ""}`);
});
console.log(`  TOTAL: ${size(cfg)} B = ${zero(cfg)} zero + ${nz(cfg)} non-zero -> ${zero(cfg)}*4 + ${nz(cfg)}*16 = ${fmt(gas(cfg))} gas`);

console.log("\n=== 3. THE 1124-BYTE execute() — where does '150 non-zero' come from? ===");
const session = defineSessionPolicy({
  account: "0x1111111111111111111111111111111111111111",
  policy: deployment.policies.sessionPolicy, manager: deployment.policies.manager,
  policyConfig: cfg, validUntil: 1_790_000_000n,
});
const exec = session.executeCall({ target: USDV, value: 0n, data: direct }).data;
console.log(`  execute() total : ${size(exec)} B = ${zero(exec)} zero + ${nz(exec)} non-zero -> ${fmt(gas(exec))} gas`);
console.log(`  embedded config : ${size(cfg)} B = ${zero(cfg)} zero + ${nz(cfg)} non-zero -> ${fmt(gas(cfg))} gas`);
console.log(`  => wrapper      : ${size(exec) - size(cfg)} B = ${zero(exec) - zero(cfg)} zero + ${nz(exec) - nz(cfg)} non-zero -> ${fmt(gas(exec) - gas(cfg))} gas`);
console.log(`  the wrapper is the PolicyBinding (account, policy, validAfter/Until, salt) + Action + ABI offsets`);

console.log("\n=== 4. CAVEAT: our fixtures are fake-cheap ===");
for (const [label, mk] of [["vanity fixtures (what we measured)", fakeAddr], ["realistic addresses", realAddr]] as const) {
  for (const n of [1, 50]) {
    const c = encodeSessionPolicyConfig({
      tokenLimits: [{ token: USDV, limit: 100_000_000n, period: 604_800n }],
      callScopes: [{ target: USDV, selectorRules: [{ selector: TRANSFER, recipients: Array.from({ length: n }, (_, i) => mk(i + 1)) }] }],
    });
    console.log(`  ${label.padEnd(36)} ${String(n).padStart(2)} recipient(s): ${String(size(c)).padStart(4)} B, ${String(nz(c)).padStart(4)} non-zero -> ${fmt(gas(c)).padStart(6)} gas`);
  }
}
console.log(`  ^ a real address is ~20 non-zero bytes; 0x...bEEF is 2. Real policies cost MORE calldata than we measured.`);

console.log("\n=== 5. THE COMPARISON THAT MATTERS: calldata vs storage, per word ===");
console.log(`  calldata, all-zero word     : 32*4  =    128 gas`);
console.log(`  calldata, realistic word    : ~12*4 + ~20*16 = ~368 gas`);
console.log(`  cold SLOAD (storage read)   :          2,100 gas   <- per word, EVERY tx, regardless of content`);
console.log(`  => storage reads cost 6-16x more than re-sending the same word as calldata.`);
console.log(`     That is why "store the config once" LOSES: the recurring read dwarfs the recurring calldata.`);
