/**
 * A4 gas measurement — 8130 side only (Safe isn't deployed on Vibenet, so Safe
 * numbers are published/canonical, cited below — not measured here).
 *
 * Reads receipt.gasUsed for the ops that map to a multisig's lifecycle:
 *   0. plain-EOA value transfer          (baseline, ~21000)
 *   1. fresh CREATE2 account setup        (create + first no-op call = one deploy tx)
 *   2. upgraded-EOA setup                 (just the 7702 delegation, no deploy)
 *   3. per-tx: one 0x79 ETH transfer      (recurring cost; cold recipient)
 *   3b. per-tx transfer to a WARM recipient (isolates AA overhead vs new-account cost)
 *   4. owner mgmt: authorizeActor         (add an admin — config change)
 *   5. batch: 3 ETH transfers, one phase  (amortization)
 *
 * Then prints a Safe-vs-8130 side-by-side and analysis computed from the measured
 * numbers.
 *
 * MEASURED (Vibenet, 2026-07-24) — Safe column = published ballparks (v1.3/1.4):
 *   op                  Safe        8130 (measured)
 *   deploy / setup      ~230–290k   112k fresh · 49k upgrade-EOA (no deploy)
 *   simple transfer     ~50–90k     42k
 *   add owner / key     ~30–60k     57k
 *   batch 3 transfers   ~90–140k    139k
 *   → AA overhead +~21k/tx over a plain EOA transfer (21000); cold recipient +~25k
 *     (EVM new-account; Safe pays it too); batching 3 saves ~62k (~31%).
 *     8130 is 1-of-N (any one key), not M-of-N — not a multisig.
 *
 * NOTE: waitForTransactionReceipt8130 returns the RAW rpc receipt (gasUsed is a
 * hex string); the plain client.waitForTransactionReceipt formats it (bigint).
 * BigInt(...) normalizes both.
 */
import { createWalletClient, http, parseEther } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import {
  authorizeActor, key, scopeUnrestricted, sendCalls8130,
  toEoa8130Account, waitForTransactionReceipt8130,
} from "viem/experimental/eip8130";
import { client, vibenet } from "../lib/chain.ts";
import { createSmartAccount, upgradeEoaTo8130, fund, sequence, eth } from "../lib/aa.ts";

const gu = (r: any) => BigInt(r.gasUsed);
const recip = () => privateKeyToAccount(generatePrivateKey()).address;
const G: Record<string, bigint> = {};

// Safe (Gnosis Safe v1.3/1.4) canonical/published gas ballparks — NOT measured
// here (no Safe on Vibenet); ranges vary by version/config.
const SAFE = { setup: "~230–290k", transfer: "~50–90k", addOwner: "~30–60k", batch3: "~90–140k" };

console.log("=== A4 gas measurement (8130, Vibenet) ===");

// 0) plain-EOA value transfer baseline
const baseEoa = privateKeyToAccount(generatePrivateKey());
console.log("baseline EOA     :", baseEoa.address, "| funded", eth(await fund(baseEoa.address, { min: parseEther("0.005") })));
const baseWallet = createWalletClient({ account: baseEoa, chain: vibenet, transport: http() });
const bh = await baseWallet.sendTransaction({ to: recip(), value: parseEther("0.0001") });
G.baseline = gu(await client.waitForTransactionReceipt({ hash: bh }));
console.log("0) plain EOA transfer     :", bh, "| gasUsed", G.baseline);

// 1) fresh CREATE2 account setup (create + no-op first call)
const { account, hash: createHash, receipt: createReceipt } = await createSmartAccount(privateKeyToAccount(generatePrivateKey()));
G.freshSetup = gu(createReceipt);
console.log("1) fresh CREATE2 setup    :", createHash, "| gasUsed", G.freshSetup);

// 2) upgraded-EOA setup: install the 7702 delegation on a fresh EOA (no deploy).
// Uses its own throwaway EOA; guarded so a transient funding hiccup on it doesn't
// abort the rest of the run (a clean run measures ~49k).
try {
  const eoa = toEoa8130Account(privateKeyToAccount(generatePrivateKey()));
  console.log("upgrade EOA      :", eoa.address, "| funded", eth(await fund(eoa.address, { min: parseEther("0.005") })));
  const up = await upgradeEoaTo8130(eoa);
  G.upgradeSetup = gu(up.receipt);
  console.log("2) upgraded-EOA setup     :", up.hash, "| gasUsed", G.upgradeSetup, up.code ? "(delegated)" : "");
} catch (e) {
  console.warn("2) upgraded-EOA setup     : SKIPPED —", (e as any).shortMessage ?? (e as Error).message.split("\n")[0]);
}

// 3) per-tx: one 0x79 ETH transfer from the deployed account (cold recipient)
const h3 = await sendCalls8130(client, { account, calls: [{ to: recip(), value: parseEther("0.0001") }], nonceKey: 0n, gas: 500_000n });
G.transfer = gu(await waitForTransactionReceipt8130(client, { hash: h3 }));
console.log("3) 0x79 ETH transfer      :", h3, "| gasUsed", G.transfer);

// 3b) per-tx transfer to a WARM (pre-funded, non-empty) recipient — isolates the
//     AA validation/dispatch overhead from the ~25k cold-account-creation cost.
const warm = recip();
await fund(warm, { min: parseEther("0.0001") }); // warm it: make it non-empty
const h3b = await sendCalls8130(client, { account, calls: [{ to: warm, value: parseEther("0.00001") }], nonceKey: 0n, gas: 500_000n });
G.transferWarm = gu(await waitForTransactionReceipt8130(client, { hash: h3b }));
console.log("3b) 0x79 transfer (warm)  :", h3b, "| gasUsed", G.transferWarm);

// 4) owner mgmt: authorize a new admin (config change)
const { local } = await sequence(account.address);
const ch = await account.change([authorizeActor(key.k1(recip()), { scope: scopeUnrestricted })], { chainId: vibenet.id, sequence: Number(local) });
const h4 = await sendCalls8130(client, { account, accountChanges: [ch], calls: [], nonceKey: 0n, gas: 500_000n });
G.authorize = gu(await waitForTransactionReceipt8130(client, { hash: h4 }));
console.log("4) authorizeActor (+admin):", h4, "| gasUsed", G.authorize);

// 5) batch: 3 ETH transfers in one atomic phase
const h5 = await sendCalls8130(client, { account, calls: [{ to: recip(), value: parseEther("0.0001") }, { to: recip(), value: parseEther("0.0001") }, { to: recip(), value: parseEther("0.0001") }], nonceKey: 0n, gas: 800_000n });
G.batch3 = gu(await waitForTransactionReceipt8130(client, { hash: h5 }));
console.log("5) batch 3 transfers      :", h5, "| gasUsed", G.batch3);

// summary
const pad = (n?: bigint) => (n === undefined ? "n/a".padStart(8) : n.toString().padStart(8));
console.log("\n=== 8130 gasUsed summary ===");
console.log("0  plain EOA transfer (baseline)   :", pad(G.baseline));
console.log("1  fresh CREATE2 setup (one-time)  :", pad(G.freshSetup));
console.log("2  upgraded-EOA setup (one-time)   :", pad(G.upgradeSetup));
console.log("3  0x79 ETH transfer (per-tx)      :", pad(G.transfer), " (+", (G.transfer - G.baseline).toString(), "vs plain EOA)");
console.log("3b 0x79 transfer, WARM recipient   :", pad(G.transferWarm), " (+", (G.transferWarm - G.baseline).toString(), "AA overhead only)");
console.log("4  authorizeActor / add admin      :", pad(G.authorize));
console.log("5  batch 3 transfers (1 phase)     :", pad(G.batch3), " (vs 3x transfer =", (3n * G.transfer).toString(), ")");

// ---- Safe vs 8130 side-by-side + analysis (Safe = published, NOT measured) ----
const k = (n?: bigint) => (n === undefined ? "n/a" : Math.round(Number(n) / 1000) + "k");
console.log("\n=== Safe vs 8130 — gas side-by-side ===");
console.log("(8130 = measured on Vibenet; Safe = published ballpark, NOT measured here)");
console.log("                         Safe           8130 (measured)");
console.log("deploy / setup         :", SAFE.setup.padEnd(14), "fresh " + k(G.freshSetup) + " · upgrade-EOA " + k(G.upgradeSetup) + " (no deploy)");
console.log("simple transfer        :", SAFE.transfer.padEnd(14), k(G.transferWarm) + " (warm recipient)");
console.log("add owner / key        :", SAFE.addOwner.padEnd(14), k(G.authorize));
console.log("batch 3 transfers      :", SAFE.batch3.padEnd(14), k(G.batch3));

console.log("\n=== analysis (computed from the measured 8130 numbers) ===");
console.log("• AA overhead per tx    : +" + (G.transferWarm - G.baseline) + " gas over a plain EOA transfer (" + G.baseline + ")");
console.log("• cold-recipient cost   : +" + (G.transfer - G.transferWarm) + " gas (EVM new-account creation; Safe pays this too)");
const sep3 = 3n * G.transfer, saved3 = sep3 - G.batch3;
console.log("• batching 3 txs saves  : " + saved3 + " gas (~" + Math.round((Number(saved3) * 100) / Number(sep3)) + "%) vs " + sep3 + " sent separately");
console.log("• per-tx vs 1-of-1 Safe : ~a wash; 8130's edge is setup (esp. no-deploy upgrade) + native batch/rotation/policies");
console.log("• 8130 is 1-of-N (any one key), NOT M-of-N — no native threshold; it is not a multisig.");
