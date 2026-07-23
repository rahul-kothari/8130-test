// Shared funding helper. If FUNDER_KEY is set in .env and the funder EOA is
// solvent, fund fresh EOAs by a plain value transfer (instant — dodges the faucet
// rate-limit). Otherwise fall back to the faucet with retries. Scripts just call
// fund(); set the funder up once via `node scripts/setup-funder.ts`.
import { createWalletClient, http, parseEther, formatEther, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { client, vibenet } from "./chain.ts";
import { drip } from "./faucet.ts";

try { process.loadEnvFile(); } catch { /* no .env — faucet fallback */ }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const funder = () => {
  const key = process.env.FUNDER_KEY as Hex | undefined;
  return key ? privateKeyToAccount(key) : null;
};

/** Fund `address` to >= min. Prefers the FUNDER_KEY gas tank (instant transfer);
 *  falls back to the faucet (with retries) when no solvent funder is available. */
export async function fund(address: Address, { min = parseEther("0.05"), tries = 20 } = {}) {
  const f = funder();
  if (f) {
    const fbal = await client.getBalance({ address: f.address });
    if (fbal >= min + parseEther("0.002")) {
      const wallet = createWalletClient({ account: f, chain: vibenet, transport: http() });
      const hash = await wallet.sendTransaction({ to: address, value: min });
      await client.waitForTransactionReceipt({ hash });
      let bal = await client.getBalance({ address }); // reads lag the receipt ~1 block
      for (let i = 0; i < 8 && bal < min; i++) { await sleep(1500); bal = await client.getBalance({ address }); }
      return bal;
    }
    console.warn(`  funder ${f.address} low (${formatEther(fbal)} ETH) — using faucet`);
  }
  let bal = await client.getBalance({ address });
  for (let attempt = 0; attempt < 3 && bal < min; attempt++) {
    await drip(address).catch(() => {});
    for (let i = 0; i < tries && bal < min; i++) { bal = await client.getBalance({ address }); if (bal < min) await sleep(1500); }
  }
  return bal;
}
