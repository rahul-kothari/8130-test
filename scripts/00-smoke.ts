// Toolchain sanity check, not an experiment. Exercises: viem fork imports
// resolve, the hosted payer co-signs, and a type-0x79 tx is attempted end to
// end. NOTE: Vibenet currently rejects the broadcast ("transaction type not
// supported" / "can't process AA_TX_TYPE yet") — see FEEDBACK.md. Re-run at the
// start of every session (Vibenet is ephemeral) to detect when that changes.
import { parseEther } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  newSmartAccount8130,
  waitForTransactionReceipt8130,
  allPhasesSucceeded,
} from "viem/experimental/eip8130";
import { createPayerClient, sendSponsoredCalls } from "viem/experimental/eip8168";
import { client, PAYER_URL } from "../lib/chain.ts";

// NB: signer is a viem LocalAccount — the skill doc's `key.k1(privateKey)` is stale.
const account = newSmartAccount8130({ signer: privateKeyToAccount(generatePrivateKey()) });
console.log("counterfactual address:", account.address);

const payer = createPayerClient({ url: PAYER_URL });
// mode "send": the payer broadcasts. (Public RPC rejects 0x79 broadcast with
// "transaction type not supported" — see FEEDBACK.md.)
const result = await sendSponsoredCalls(client, {
  account,
  payerClient: payer,
  mode: "send",
  accountChanges: [account.createChange], // first tx: deploy + execute atomically
  calls: [{ to: account.address, value: parseEther("0") }],
  gas: 2_000_000n,
  context: { flow: "transact" },
});
const hash = typeof result === "string" ? result : (result.hash ?? result.transactionHash);
console.log("tx hash:", hash);

const receipt = await waitForTransactionReceipt8130(client, { hash });
console.log("status:", receipt.status, "gasUsed:", receipt.gasUsed);
if (!allPhasesSucceeded(receipt)) throw new Error("SMOKE FAIL: a phase reverted");

const code = await client.getCode({ address: account.address });
console.log("code length at account:", code ? (code.length - 2) / 2 : 0, "bytes");
console.log("SMOKE OK");
