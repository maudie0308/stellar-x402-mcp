import { Keypair } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it } from "vitest";
import {
  AgentBudgetError,
  type AgentSorobanBackend,
  X402AgentClient,
} from "../src/agent/x402AgentClient.js";
import {
  type RunningOrbitGateServer,
  startOrbitGateServer,
} from "../src/gateway/server.js";
import { getNativeXlmContractId, stellarExpertTxUrl } from "../src/stellar/config.js";
import type { PaymentVerifier } from "../src/stellar/sorobanAllowance.js";

const NATIVE_SAC = getNativeXlmContractId();

describe("Autonomous X402AgentClient Budget & Fail-Closed Enforcement", () => {
  let running: RunningOrbitGateServer | null = null;

  afterEach(async () => {
    if (running) {
      await running.close();
      running = null;
    }
  });

  function createStatefulMockNetwork(initialAllowance: bigint) {
    let remainingAllowance = initialAllowance;
    let txCounter = 0;
    const settledTxs = new Map<
      string,
      { spender: string; from: string; to: string; amountStroops: bigint; ledger: number }
    >();

    const soroban: AgentSorobanBackend = {
      assetContractId: NATIVE_SAC,
      async allowance() {
        return remainingAllowance;
      },
      async transferFrom(params) {
        if (remainingAllowance < params.amountStroops) {
          throw new Error("On-chain SEP-41 allowance exceeded");
        }
        remainingAllowance -= params.amountStroops;
        txCounter += 1;
        const txHash = txCounter.toString(16).padStart(64, "a");
        const ledger = 6_500_500 + txCounter;
        settledTxs.set(txHash, {
          spender: params.spenderKeypair.publicKey(),
          from: params.fromPublicKey,
          to: params.toPublicKey,
          amountStroops: params.amountStroops,
          ledger,
        });
        return {
          txHash,
          ledger,
          explorerUrl: stellarExpertTxUrl(txHash),
          spender: params.spenderKeypair.publicKey(),
          from: params.fromPublicKey,
          to: params.toPublicKey,
          amountStroops: params.amountStroops,
        };
      },
    };

    const verifier: PaymentVerifier = {
      async verifyTransferFromTransaction(txHash, exp) {
        const tx = settledTxs.get(txHash);
        if (!tx) {
          return { valid: false, code: "TX_NOT_FOUND", reason: "Not found" };
        }
        if (tx.to !== exp.payTo || tx.amountStroops < exp.minAmountStroops) {
          return { valid: false, code: "INSUFFICIENT_AMOUNT", reason: "Mismatch" };
        }
        return {
          valid: true,
          proof: {
            txHash,
            ledger: tx.ledger,
            contractId: NATIVE_SAC,
            method: "transfer_from",
            spender: tx.spender,
            from: tx.from,
            to: tx.to,
            amountStroops: tx.amountStroops.toString(),
            explorerUrl: stellarExpertTxUrl(txHash),
            verifiedVia: "soroban-rpc-event+invocation",
          },
        };
      },
    };

    return {
      soroban,
      verifier,
      setAllowance(next: bigint) {
        remainingAllowance = next;
      },
      getTxCount() {
        return txCounter;
      },
    };
  }

  it("pays via transfer_from, decrements allowance, logs receipts, and fails closed on cap & revocation", async () => {
    const principal = Keypair.random().publicKey();
    const agent = Keypair.random();
    const merchant = Keypair.random().publicKey();

    // Grant 1,000,000 stroops (0.10 XLM) total allowance
    const mockNet = createStatefulMockNetwork(1_000_000n);
    running = await startOrbitGateServer({
      payTo: merchant,
      verifier: mockNet.verifier,
    });

    const client = new X402AgentClient({
      gatewayUrl: running.url,
      principalPublicKey: principal,
      agentKeypair: agent,
      soroban: mockNet.soroban,
      maxStroopsPerCall: 600_000n, // Local per-call ceiling: 0.06 XLM
    });

    // 1. Local ceiling fail-closed: csv_reconcile_diff costs 750,000 > 600,000
    await expect(
      client.callTool("csv_reconcile_diff", {
        baselineCsv: "id\n1",
        candidateCsv: "id\n2",
        keyColumn: "id",
      })
    ).rejects.toMatchObject({
      name: "AgentBudgetError",
      code: "LOCAL_CALL_CEILING_EXCEEDED",
    });
    expect(mockNet.getTxCount()).toBe(0);

    // 2. Allowed call: json_schema_audit costs 500,000 <= 600,000 (remaining: 500,000)
    const res1 = await client.callTool<{ valid: boolean }>("json_schema_audit", {
      schema: { type: "object", required: ["ok"] },
      payload: { ok: true },
    });
    expect(res1.toolOutput.valid).toBe(true);
    expect(res1.auditReceipt.allowanceBeforeStroops).toBe("1000000");
    expect(res1.auditReceipt.allowanceAfterStroops).toBe("500000");
    expect(client.getAuditLog()).toHaveLength(1);

    // 3. Second allowed call: markdown_table_extract costs 350,000 (remaining: 150,000)
    const res2 = await client.callTool<{ tableCount: number }>(
      "markdown_table_extract",
      { markdown: "| col |\n| --- |\n| val |" }
    );
    expect(res2.toolOutput.tableCount).toBe(1);
    expect(res2.auditReceipt.allowanceAfterStroops).toBe("150000");

    // 4. Budget cap exhausted: next markdown_table_extract needs 350,000 > 150,000
    await expect(
      client.callTool("markdown_table_extract", {
        markdown: "| col |\n| --- |\n| val2 |",
      })
    ).rejects.toMatchObject({
      name: "AgentBudgetError",
      code: "INSUFFICIENT_ONCHAIN_ALLOWANCE",
    });
    expect(mockNet.getTxCount()).toBe(2);

    // 5. Principal revokes allowance to 0 -> fails closed with ALLOWANCE_REVOKED_OR_ZERO
    mockNet.setAllowance(0n);
    try {
      await client.callTool("markdown_table_extract", {
        markdown: "| col |\n| --- |\n| val3 |",
      });
      expect.unreachable("Should have thrown AgentBudgetError");
    } catch (err) {
      expect(err).toBeInstanceOf(AgentBudgetError);
      expect((err as AgentBudgetError).code).toBe("ALLOWANCE_REVOKED_OR_ZERO");
    }
    expect(mockNet.getTxCount()).toBe(2);
  });
});
