// EIP-8130 convenience helpers for Vibenet experiments. Built on lib/chain.ts
// (client, vibenet) and lib/fund.ts (funding). Everything here is ephemeral.
import { formatEther, parseEther, type Address, type Hex } from "viem";
import {
  newSmartAccount8130,
  sendCalls8130,
  waitForTransactionReceipt8130,
  getConfigSequence8130,
  isActor8130,
  getActorConfig8130,
  type ToEoa8130AccountReturnType,
  type NewSmartAccount8130Parameters,
} from "viem/experimental/eip8130";
import { client } from "./chain.ts";
import { assertConfigUsable, deployment, vibenetCommit } from "./deployment.ts";
import { fund } from "./fund.ts";

// Everything in this module creates accounts or changes config — refuse to run
// while the node/contract mismatch would silently brick them (see FEEDBACK.md).
assertConfigUsable();

/** Fund fresh EOAs via the FUNDER_KEY gas tank (falls back to the faucet). */
export { fund };

// Addresses come from lib/deployment.ts (read live off Vibenet), NOT the fork's
// `canonicalEip8130Deployment` — a reset recompiles the contracts and moves them.
export { deployment, vibenetCommit };
export const impl = deployment.accounts.default;
export const accountConfig = deployment.accountConfiguration;

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const eth = (wei: bigint) => `${formatEther(wei)} ETH`;

/** True if `code` is the 7702 designator pointing at the DefaultAccount impl. */
export const isDelegated = (code?: Hex | null) =>
  !!code && code.toLowerCase() === `0xef0100${impl.slice(2).toLowerCase()}`;

/** Install the 8130 delegation on a bare EOA (A1's upgrade). Polls for code. */
export async function upgradeEoaTo8130(
  account: ToEoa8130AccountReturnType,
  { gas = 500_000n } = {},
) {
  const hash = await sendCalls8130(client, {
    account,
    accountChanges: [account.delegate(impl)],
    calls: [],
    nonceKey: 0n,
    gas,
  });
  const receipt = await waitForTransactionReceipt8130(client, { hash });
  let code: Hex | undefined;
  for (let i = 0; i < 10; i++) {
    code = await client.getCode({ address: account.address });
    if (isDelegated(code)) break;
    await sleep(1500);
  }
  return { hash, receipt, code };
}

/** Live config sequences, defaulting to 0 if the account has no config yet. */
export async function sequence(address: Address) {
  return getConfigSequence8130(client, { accountConfiguration: accountConfig, account: address })
    .catch(() => ({ local: 0n, multichain: 0n }));
}

/** Whether `actorId` is authorized on `address`, plus its stored config (raw). */
export async function actorInfo(address: Address, actorId: Hex) {
  // Pass `accountConfiguration` explicitly — these actions default to the fork's
  // stale canonical address and would read a contract with no code.
  const [authorized, config] = await Promise.all([
    isActor8130(client, { account: address, actorId, accountConfiguration: accountConfig }).catch(() => null),
    getActorConfig8130(client, { account: address, actorId, accountConfiguration: accountConfig }).catch(() => null),
  ]);
  return { authorized, config };
}

/** Create + deploy a fresh CREATE2 smart account (signer = initial admin). Its
 * address is derived, NOT the signer's address — no private key backs it. */
export async function createSmartAccount(
  signer: NewSmartAccount8130Parameters["signer"],
  { min = parseEther("0.005"), gas = 500_000n } = {},
) {
  // Both default to the fork's stale canonical addresses; `accountConfigAddress`
  // is also the CREATE2 deployer, so a wrong one derives a different address.
  const account = newSmartAccount8130({ signer, accountConfigAddress: accountConfig, implementation: impl });
  const funded = await fund(account.address, { min });
  const hash = await sendCalls8130(client, {
    account,
    accountChanges: [account.createChange],
    calls: [{ to: account.address, value: 0n }], // no-op call; first tx deploys
    nonceKey: 0n,
    gas,
  });
  const receipt = await waitForTransactionReceipt8130(client, { hash });
  let code: Hex | undefined;
  for (let i = 0; i < 10; i++) {
    code = await client.getCode({ address: account.address });
    if (code && code !== "0x") break;
    await sleep(1500);
  }
  return { account, funded, hash, receipt, code };
}
