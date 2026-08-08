// Live EIP-8130 contract addresses, read from Vibenet itself.
//
// A Vibenet reset doesn't just wipe state — it RECOMPILES and redeploys the 8130
// contracts, so the viem fork's `canonicalEip8130Deployment` (documented as
// bytecode-derived and therefore identical on every chain) goes stale. On
// 2026-07-30 six of nine addresses moved and every 8130 call silently hit `0x`
// code on a chain that was running 8130 fine. So resolve the map from Vibenet's
// own /contracts endpoint and assert the code is really there — the next reset
// should fail on line one instead of ten calls deep.
import type { Address } from "viem";
import { accountConfigAddress as nodeAccountConfiguration } from "viem/experimental/eip8130";
import { client, NFV, USDV } from "./chain.ts";

const CONTRACTS_URL = "https://api.vibes.base.org/api/vibenet/contracts";

// `redirect: "error"` on purpose: the old host (vibes.base.org) now 302s to a
// landing page, and following that quietly yields HTML instead of a 404.
const res = await fetch(CONTRACTS_URL, { redirect: "error" });
if (!res.ok) throw new Error(`vibenet /contracts ${res.status} — has the API host moved again?`);
const live = (await res.json()) as {
  _commit: string;
  eip8130: Record<string, Address>;
  usdv: Address;
  nfv: Address;
};
const c = live.eip8130;

/** Vibenet build the addresses came from — changes on a reset. */
export const vibenetCommit = live._commit;

/** Same shape as the fork's `getEip8130Deployment`, but resolved live. */
export const deployment = {
  accountConfiguration: c.AccountConfiguration,
  accounts: { default: c.DefaultAccount, defaultHighRate: c.CanonicalHighRatePayerAccount },
  authenticators: {
    k1: "0x0000000000000000000000000000000000000001" as Address, // native sentinel, not a contract
    p256: c.P256Authenticator,
    webAuthn: c.WebAuthnAuthenticator,
    delegate: c.DelegateAuthenticator,
    alwaysValid: c.AlwaysValidAuthenticator,
  },
  policies: { manager: c.PolicyManager, sessionPolicy: c.SessionPolicy },
};

// The execution client enshrines ACCOUNT_CONFIG_ADDRESS: it is the CREATE2 deployer
// for every account address AND the contract every config read/write routes through.
// If the deployed AccountConfiguration is at a DIFFERENT address than the one the
// client enshrines, 8130 config operations don't revert — they hit a codeless
// address, return empty, and no-op. Accounts then create with `status 0x1` and brick
// on their second tx (`actor is not bound`), funds included.
//
// lib/aa.ts calls `assertConfigUsable()` on import, so every account-op script
// refuses to run. Read-only work against the (healthy) policy contracts may import
// this module directly and proceed despite `nodeConfigMismatch`.
export let nodeConfigMismatch: string | null = null;
if (nodeAccountConfiguration.toLowerCase() !== c.AccountConfiguration.toLowerCase()) {
  const enshrinedCode = await client.getCode({ address: nodeAccountConfiguration });
  if (!enshrinedCode || enshrinedCode === "0x")
    nodeConfigMismatch =
      `Vibenet node/contract mismatch — 8130 config operations are BROKEN.\n` +
      `  client enshrines : ${nodeAccountConfiguration} (no code)\n` +
      `  /contracts says  : ${c.AccountConfiguration}\n` +
      `  vibenet build    : ${live._commit}\n` +
      `Accounts will create with status 0x1 and brick on their 2nd tx. Only the\n` +
      `EOA/7702 path (delegate + batched calls) works. See FEEDBACK.md.`;
}

/** Throw if account/config operations would silently no-op. */
export function assertConfigUsable() {
  if (nodeConfigMismatch) throw new Error(nodeConfigMismatch);
}

const missing: string[] = [];
await Promise.all(
  Object.entries({ ...c, usdv: live.usdv, nfv: live.nfv }).map(async ([name, address]) => {
    const code = await client.getCode({ address });
    if (!code || code === "0x") missing.push(`${name} @ ${address}`);
  }),
);
if (missing.length)
  throw new Error(`8130 contracts have no code (Vibenet reset?): ${missing.join(", ")}`);

// lib/chain.ts pins the test-token addresses; a reset moves those too.
for (const [name, pinned, actual] of [
  ["USDV", USDV, live.usdv],
  ["NFV", NFV, live.nfv],
] as const)
  if (pinned.toLowerCase() !== actual.toLowerCase())
    throw new Error(`lib/chain.ts ${name} is stale: pinned ${pinned}, live ${actual}`);
