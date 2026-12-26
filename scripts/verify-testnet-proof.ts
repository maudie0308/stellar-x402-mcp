/**
 * Verify-only judge script: re-checks every transaction recorded in
 * docs/TESTNET_PROOF.json against public Stellar Testnet infrastructure.
 *
 * - Needs NO keys, NO funding and submits NOTHING (read-only RPC/HTTP calls).
 * - Primary path: Soroban RPC `getTransaction` + the same XDR decoder the
 *   gateway uses (invocation args + SEP-41 `transfer` events).
 * - Fallback path: Soroban RPC only retains recent history (~7 days on SDF
 *   testnet). If a hash has aged out (NOT_FOUND), the script falls back to
 *   Horizon testnet, which keeps full history, and confirms status + ledger.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { rpc } from "@stellar/stellar-sdk";
import { DEFAULT_TESTNET_RPC_URL } from "../src/stellar/config.js";
import {
  inspectSorobanTransactionResponse,
  verifySorobanTransferFromResponse,
} from "../src/stellar/txVerification.js";
import type { TestnetProofReport, TestnetProofTransaction } from "../src/types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const DEFAULT_HORIZON_URL = "https://horizon-testnet.stellar.org";

type ProofTx = TestnetProofTransaction;

interface CheckResult {
  step: string;
  ok: boolean;
  via: string;
  detail: string;
}

async function checkViaHorizon(horizonUrl: string, tx: ProofTx): Promise<CheckResult> {
  const res = await fetch(`${horizonUrl}/transactions/${tx.txHash}`);
  if (!res.ok) {
    return { step: tx.step, ok: false, via: "horizon", detail: `HTTP ${res.status}` };
  }
  const body = (await res.json()) as { successful?: boolean; ledger?: number };
  const ok = body.successful === true && body.ledger === tx.ledger;
  return {
    step: tx.step,
    ok,
    via: "horizon (outside Soroban RPC retention window)",
    detail: `successful=${body.successful} ledger=${body.ledger} (expected ${tx.ledger})`,
  };
}

async function checkTx(
  server: rpc.Server,
  horizonUrl: string,
  sac: string,
  tx: ProofTx
): Promise<CheckResult> {
  const response = await server.getTransaction(tx.txHash);
  if (response.status === rpc.Api.GetTransactionStatus.NOT_FOUND) {
    return checkViaHorizon(horizonUrl, tx);
  }

  const inspected = inspectSorobanTransactionResponse(tx.txHash, response);
  if (inspected.status !== "SUCCESS" || inspected.ledger !== tx.ledger) {
    return {
      step: tx.step,
      ok: false,
      via: "soroban-rpc",
      detail: `status=${inspected.status} ledger=${inspected.ledger} (expected ${tx.ledger})`,
    };
  }

  if (tx.operation === "transfer_from") {
    const verdict = verifySorobanTransferFromResponse(tx.txHash, response, {
      assetContractId: sac,
      payTo: String(tx.to),
      minAmountStroops: BigInt(tx.amountStroops),
      expectedPayer: String(tx.from),
      expectedSpender: String(tx.spender),
    });
    return verdict.valid
      ? {
          step: tx.step,
          ok: true,
          via: verdict.proof.verifiedVia,
          detail: `transfer_from ${verdict.proof.amountStroops} stroops -> ${verdict.proof.to}`,
        }
      : { step: tx.step, ok: false, via: "soroban-rpc", detail: `${verdict.code}: ${verdict.reason}` };
  }

  // approve / revoke are both SEP-41 approve(from, spender, amount, expiration_ledger)
  const approve = inspected.invocations.find(
    (inv) => inv.contractId === sac && inv.method === "approve"
  );
  if (!approve) {
    return { step: tx.step, ok: false, via: "soroban-rpc", detail: "no SEP-41 approve invocation on SAC" };
  }
  const [from, spender, amount] = approve.args;
  const ok =
    from === tx.from && spender === tx.spender && String(amount) === String(tx.amountStroops);
  return {
    step: tx.step,
    ok,
    via: "soroban-rpc-invocation",
    detail: `approve(from=${String(from).slice(0, 6)}…, spender=${String(spender).slice(0, 6)}…, amount=${String(amount)})`,
  };
}

async function main(): Promise<void> {
  const proofPath = path.join(PROJECT_ROOT, "docs", "TESTNET_PROOF.json");
  const proof = JSON.parse(await readFile(proofPath, "utf8")) as TestnetProofReport;
  const rpcUrl = process.env.STELLAR_RPC_URL ?? proof.rpcUrl ?? DEFAULT_TESTNET_RPC_URL;
  const horizonUrl = process.env.STELLAR_HORIZON_URL ?? DEFAULT_HORIZON_URL;
  const server = new rpc.Server(rpcUrl);

  console.log("=== OrbitGate: verify committed Stellar Testnet proof (read-only, no keys) ===");
  console.log(`Proof file:      docs/TESTNET_PROOF.json (generated ${proof.generatedAt})`);
  console.log(`Soroban RPC:     ${rpcUrl}`);
  console.log(`Native XLM SAC:  ${proof.nativeXlmSacContractId}\n`);

  let failures = 0;
  for (const tx of proof.transactions) {
    let result: CheckResult;
    try {
      result = await checkTx(server, horizonUrl, proof.nativeXlmSacContractId, tx);
    } catch (err) {
      result = {
        step: tx.step,
        ok: false,
        via: "error",
        detail: err instanceof Error ? err.message : String(err),
      };
    }
    if (!result.ok) failures += 1;
    console.log(
      `${result.ok ? "PASS" : "FAIL"}  ${result.step.padEnd(5)} ${tx.operation.padEnd(13)} ledger ${tx.ledger}  [${result.via}]  ${result.detail}`
    );
    console.log(`      ${tx.explorerUrl}`);
  }

  console.log(
    failures === 0
      ? `\nALL ${proof.transactions.length} TESTNET TRANSACTIONS VERIFIED`
      : `\n${failures} of ${proof.transactions.length} transactions FAILED verification`
  );
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("Proof verification crashed:", err);
  process.exit(1);
});
