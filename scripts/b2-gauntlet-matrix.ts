// B2: run each CompatGauntlet pattern as a REAL transaction from each account
// state, record pass/revert. States available today (native 0x79 disabled):
//   - plain EOA        (OWNER_NEW: no code)
//   - delegated EOA    (EOA_MAIN: 0xef0100… → DefaultAccount via vanilla 7702)
// Re-run with more states (implicit-actor 8130, fresh CREATE2, sponsored) once
// Vibenet re-enables AA_TX_TYPE.
import { createWalletClient, http, parseEther, encodeFunctionData } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { client, vibenet } from "../lib/chain.ts";

const GAUNTLET = "0xb9953aFBc2FE1ce3eAE0707fe62aA45AB5C323AA" as const;

const abi = [
  { type: "function", name: "gateTxOriginSender", inputs: [], outputs: [], stateMutability: "nonpayable" },
  { type: "function", name: "gateCodeLenZero", inputs: [], outputs: [], stateMutability: "nonpayable" },
  { type: "function", name: "gate7702Aware", inputs: [], outputs: [], stateMutability: "nonpayable" },
  { type: "function", name: "gateTxOriginAuth", inputs: [{ name: "owner", type: "address" }], outputs: [], stateMutability: "nonpayable" },
  { type: "function", name: "refundViaTransfer", inputs: [], outputs: [], stateMutability: "payable" },
  { type: "function", name: "oncePerBlock", inputs: [], outputs: [], stateMutability: "nonpayable" },
  { type: "function", name: "probe", inputs: [], outputs: [{ type: "address" }, { type: "address" }, { type: "uint256" }], stateMutability: "view" },
] as const;

const states = [
  { label: "plain EOA", key: process.env.OWNER_NEW_KEY! },
  { label: "7702-delegated EOA", key: process.env.EOA_MAIN_KEY! },
];

const patterns = [
  { name: "tx.origin == msg.sender", fn: "gateTxOriginSender", args: [] as unknown[], value: 0n },
  { name: "code.length == 0", fn: "gateCodeLenZero", args: [], value: 0n },
  { name: "0xef0100-aware gate", fn: "gate7702Aware", args: [], value: 0n },
  { name: "tx.origin auth(self)", fn: "gateTxOriginAuth", args: ["SELF"], value: 0n },
  { name: "transfer() refund", fn: "refundViaTransfer", args: [], value: parseEther("0.0001") },
  { name: "once per block", fn: "oncePerBlock", args: [], value: 0n },
];

const rows: string[][] = [];
for (const state of states) {
  const account = privateKeyToAccount(state.key as `0x${string}`);
  const wallet = createWalletClient({ account, chain: vibenet, transport: http() });
  const row: string[] = [state.label];
  for (const p of patterns) {
    const args = p.args.map((a) => (a === "SELF" ? account.address : a));
    let outcome: string;
    try {
      // simulate first to get the revert reason cheaply, then send for real to
      // keep tx.origin semantics honest (eth_call can lie about origin)
      const data = encodeFunctionData({ abi, functionName: p.fn as never, args: args as never });
      const hash = await wallet.sendTransaction({ to: GAUNTLET, data, value: p.value, gas: 200_000n });
      const receipt = await client.waitForTransactionReceipt({ hash });
      outcome = receipt.status === "success" ? "PASS" : "REVERT";
    } catch (e) {
      outcome = `ERROR(${(e as Error).message.split("\n")[0].slice(0, 40)})`;
    }
    row.push(outcome);
    console.log(`${state.label} × ${p.name} → ${outcome}`);
  }
  rows.push(row);
}

console.log("\n| account state | " + patterns.map((p) => p.name).join(" | ") + " |");
console.log("|" + "---|".repeat(patterns.length + 1));
for (const r of rows) console.log("| " + r.join(" | ") + " |");
