import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair } from "@stellar/stellar-sdk";
import { AgentBudgetError, X402AgentClient } from "../src/agent/x402AgentClient.js";
import { startOrbitGateServer } from "../src/gateway/server.js";
import {
  DEFAULT_NETWORK_ID,
  DEFAULT_NETWORK_PASSPHRASE,
  DEFAULT_TESTNET_RPC_URL,
  formatStroopsToXlm,
  getNativeXlmContractId,
  stellarExpertAccountUrl,
  stellarExpertContractUrl,
} from "../src/stellar/config.js";
import { SorobanAllowanceClient } from "../src/stellar/sorobanAllowance.js";
import type { TestnetProofReport } from "../src/types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

async function main(): Promise<void> {
  const rpcUrl = process.env.STELLAR_RPC_URL ?? DEFAULT_TESTNET_RPC_URL;
  const nativeXlmSac = getNativeXlmContractId(DEFAULT_NETWORK_PASSPHRASE);

  console.log("=== OrbitGate: Live Stellar Testnet SEP-41 + x402 MCP Proof ===");
  console.log(`RPC URL:         ${rpcUrl}`);
  console.log(`Native XLM SAC:  ${nativeXlmSac}`);

  // Generate ephemeral keypairs strictly in memory. Secret keys are NEVER logged or persisted.
  const principal = Keypair.random();
  const agent = Keypair.random();
  const merchant = Keypair.random();

  console.log(`Principal (G):   ${principal.publicKey()}`);
  console.log(`Agent (G):       ${agent.publicKey()}`);
  console.log(`Merchant (G):    ${merchant.publicKey()}`);

  const soroban = new SorobanAllowanceClient({
    rpcUrl,
    networkPassphrase: DEFAULT_NETWORK_PASSPHRASE,
    assetContractId: nativeXlmSac,
  });

  console.log("\n[1/7] Funding ephemeral Principal, Agent, and Merchant via Stellar Testnet Friendbot...");
  await Promise.all([
    soroban.fundAccountWithFriendbot(principal.publicKey()),
    soroban.fundAccountWithFriendbot(agent.publicKey()),
    soroban.fundAccountWithFriendbot(merchant.publicKey()),
  ]);

  const [principalBalStart, merchantBalStart] = await Promise.all([
    soroban.balance(principal.publicKey()),
    soroban.balance(merchant.publicKey()),
  ]);
  console.log(
    `  Funded! Principal balance: ${formatStroopsToXlm(principalBalStart)} XLM | Merchant balance: ${formatStroopsToXlm(merchantBalStart)} XLM`
  );

  // Start real local OrbitGate MCP + x402 Gateway server wired to live Stellar Testnet Soroban RPC
  const gateway = await startOrbitGateServer({
    host: "127.0.0.1",
    port: 0,
    payTo: merchant.publicKey(),
    rpcUrl,
    assetContractId: nativeXlmSac,
    verifier: soroban,
  });

  try {
    console.log(`\n[2/7] OrbitGate MCP Gateway listening at ${gateway.url}/mcp`);

    // Verify unpaid call returns HTTP 402 Payment Required
    const unpaidRes = await fetch(`${gateway.url}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "markdown_table_extract",
          arguments: { markdown: "| asset | network |\n| --- | --- |\n| XLM | testnet |" },
        },
      }),
    });
    const unpaidJson = (await unpaidRes.json()) as { x402?: { challengeId: string } };
    if (unpaidRes.status !== 402 || !unpaidJson.x402?.challengeId) {
      throw new Error(`Expected unpaid 402 challenge, got HTTP ${unpaidRes.status}`);
    }
    console.log(
      `  Unpaid tools/call -> HTTP ${unpaidRes.status} Payment Required (challengeId: ${unpaidJson.x402.challengeId})`
    );

    // Tx 1: Principal grants strict delegated SEP-41 allowance (0.20 XLM = 2,000,000 stroops)
    console.log("\n[3/7] Tx 1: Principal approving 0.2000000 XLM (2,000,000 stroops) SEP-41 allowance to Agent...");
    const approveAmount = 2_000_000n;
    const approveRes = await soroban.approve({
      fromKeypair: principal,
      spenderPublicKey: agent.publicKey(),
      amountStroops: approveAmount,
      expirationLedgerOffset: 5000,
    });
    const allowanceAfterApprove = await soroban.allowance(
      principal.publicKey(),
      agent.publicKey()
    );
    console.log(`  Tx 1 confirmed in ledger ${approveRes.ledger}: ${approveRes.txHash}`);
    console.log(`  Live on-chain allowance: ${formatStroopsToXlm(allowanceAfterApprove)} XLM (${allowanceAfterApprove} stroops)`);

    // Configure autonomous x402 Agent Client (holds ONLY agent keypair — zero access to principal secret!)
    const agentClient = new X402AgentClient({
      gatewayUrl: gateway.url,
      principalPublicKey: principal.publicKey(),
      agentKeypair: agent,
      soroban,
      maxStroopsPerCall: 1_000_000n, // 0.10 XLM max per individual tool call
      expectedAssetContractId: nativeXlmSac,
    });

    // Tx 2: Paid MCP tool call #1 -> json_schema_audit (0.05 XLM = 500,000 stroops)
    console.log("\n[4/7] Tx 2: Autonomous Agent calling MCP tool 'json_schema_audit' (0.0500000 XLM)...");
    const call1 = await agentClient.callTool<{
      valid: boolean;
      errorCount: number;
      checkedPaths: number;
      errors: Array<{ path: string; rule: string; message: string }>;
    }>("json_schema_audit", {
      schema: {
        type: "object",
        required: ["asset", "network", "maxStroops"],
        additionalProperties: false,
        properties: {
          asset: { type: "string", enum: ["XLM", "USDC"] },
          network: { type: "string", pattern: "^stellar:(testnet|mainnet)$" },
          maxStroops: { type: "integer", minimum: 100000, maximum: 50000000 },
        },
      },
      payload: {
        asset: "XLM",
        network: "stellar:testnet",
        maxStroops: 2000000,
      },
    });
    console.log(
      `  Tx 2 confirmed in ledger ${call1.paymentReceipt.ledger}: ${call1.paymentReceipt.txHash}`
    );
    console.log(
      `  Gateway verification: ${call1.paymentReceipt.verifiedVia} | Tool valid=${call1.toolOutput.valid}, checkedPaths=${call1.toolOutput.checkedPaths}`
    );
    console.log(
      `  Remaining on-chain allowance: ${formatStroopsToXlm(call1.auditReceipt.allowanceAfterStroops)} XLM`
    );

    // Tx 3: Paid MCP tool call #2 -> csv_reconcile_diff (0.075 XLM = 750,000 stroops)
    console.log("\n[5/7] Tx 3: Autonomous Agent calling MCP tool 'csv_reconcile_diff' (0.0750000 XLM)...");
    const call2 = await agentClient.callTool<{
      keyColumn: string;
      summary: Record<string, number>;
      numericDrift: Record<string, { baselineSum: number; candidateSum: number; delta: number }>;
    }>("csv_reconcile_diff", {
      keyColumn: "invoice_id",
      numericColumns: ["amount_xlm"],
      baselineCsv: [
        "invoice_id,counterparty,amount_xlm,status",
        "INV-101,OrbitCloud,12.50,settled",
        "INV-102,SorobanLab,8.00,pending",
        "INV-103,StellarData,4.25,settled",
      ].join("\n"),
      candidateCsv: [
        "invoice_id,counterparty,amount_xlm,status",
        "INV-101,OrbitCloud,12.50,settled",
        "INV-102,SorobanLab,9.50,settled",
        "INV-104,NovaIndex,3.00,settled",
      ].join("\n"),
    });
    console.log(
      `  Tx 3 confirmed in ledger ${call2.paymentReceipt.ledger}: ${call2.paymentReceipt.txHash}`
    );
    console.log(
      `  Gateway verification: ${call2.paymentReceipt.verifiedVia} | Drift delta=${call2.toolOutput.numericDrift.amount_xlm.delta} XLM`
    );
    console.log(
      `  Remaining on-chain allowance: ${formatStroopsToXlm(call2.auditReceipt.allowanceAfterStroops)} XLM`
    );

    // Replay attack check: attempt to reuse Tx 2's txHash on a fresh challenge
    console.log("\n[6/7] Security Check: Testing single-use replay rejection with Tx 2 hash...");
    const replayRes = await fetch(`${gateway.url}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Payment": JSON.stringify({
          txHash: call1.paymentReceipt.txHash,
          challengeId: unpaidJson.x402.challengeId,
          payer: principal.publicKey(),
          spender: agent.publicKey(),
        }),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 99,
        method: "tools/call",
        params: {
          name: "markdown_table_extract",
          arguments: { markdown: "| asset | network |\n| --- | --- |\n| XLM | testnet |" },
        },
      }),
    });
    const replayJson = (await replayRes.json()) as {
      error?: { data?: { code?: string } };
    };
    const replayErrorCode = replayJson.error?.data?.code ?? "UNKNOWN";
    if (replayRes.status !== 409 || replayErrorCode !== "TX_REPLAY_DETECTED") {
      throw new Error(
        `Replay check failed: expected 409 TX_REPLAY_DETECTED, got ${replayRes.status} ${replayErrorCode}`
      );
    }
    console.log(`  Replay rejected cleanly: HTTP ${replayRes.status} (${replayErrorCode})`);

    // Tx 4: Principal invokes instant on-chain kill switch (revoke -> 0 stroops)
    console.log("\n[7/7] Tx 4: Principal revoking Agent allowance on-chain (kill-switch -> 0 XLM)...");
    const revokeRes = await soroban.revoke({
      fromKeypair: principal,
      spenderPublicKey: agent.publicKey(),
    });
    const allowanceAfterRevoke = await soroban.allowance(
      principal.publicKey(),
      agent.publicKey()
    );
    console.log(`  Tx 4 confirmed in ledger ${revokeRes.ledger}: ${revokeRes.txHash}`);
    console.log(`  Live on-chain allowance after revoke: ${allowanceAfterRevoke} stroops`);

    let revocationBlockedCode = "";
    try {
      await agentClient.callTool("markdown_table_extract", {
        markdown: "| tool | cost |\n| --- | --- |\n| audit | 0.05 |",
      });
      throw new Error("Expected post-revocation tool call to fail closed, but it succeeded!");
    } catch (err) {
      if (err instanceof AgentBudgetError && err.code === "ALLOWANCE_REVOKED_OR_ZERO") {
        revocationBlockedCode = err.code;
        console.log(`  Post-revocation call failed closed: ${err.code}`);
      } else {
        throw err;
      }
    }

    const report: TestnetProofReport = {
      project: "OrbitGate (stellar-x402-mcp)",
      generatedAt: new Date().toISOString(),
      network: DEFAULT_NETWORK_ID,
      networkPassphrase: DEFAULT_NETWORK_PASSPHRASE,
      rpcUrl,
      nativeXlmSacContractId: nativeXlmSac,
      nativeXlmSacExplorerUrl: stellarExpertContractUrl(nativeXlmSac),
      accounts: {
        principal: {
          publicKey: principal.publicKey(),
          explorerUrl: stellarExpertAccountUrl(principal.publicKey()),
          role: "Human wallet principal granting & revoking SEP-41 delegated budget",
        },
        agent: {
          publicKey: agent.publicKey(),
          explorerUrl: stellarExpertAccountUrl(agent.publicKey()),
          role: "Autonomous AI agent spender executing transfer_from (zero principal custody)",
        },
        merchant: {
          publicKey: merchant.publicKey(),
          explorerUrl: stellarExpertAccountUrl(merchant.publicKey()),
          role: "OrbitGate x402 MCP gateway merchant recipient",
        },
      },
      transactions: [
        {
          step: "Tx 1",
          label: "Principal SEP-41 approve() delegated allowance",
          operation: "approve",
          txHash: approveRes.txHash,
          ledger: approveRes.ledger,
          explorerUrl: approveRes.explorerUrl,
          from: principal.publicKey(),
          spender: agent.publicKey(),
          amountStroops: approveAmount.toString(),
          amountXlm: formatStroopsToXlm(approveAmount),
          expirationLedger: approveRes.expirationLedger,
        },
        {
          step: "Tx 2",
          label: "Agent SEP-41 transfer_from() for MCP json_schema_audit",
          operation: "transfer_from",
          txHash: call1.paymentReceipt.txHash,
          ledger: call1.paymentReceipt.ledger,
          explorerUrl: call1.paymentReceipt.explorerUrl,
          from: principal.publicKey(),
          spender: agent.publicKey(),
          to: merchant.publicKey(),
          amountStroops: call1.paymentReceipt.amountStroops,
          amountXlm: formatStroopsToXlm(call1.paymentReceipt.amountStroops),
          toolName: "json_schema_audit",
          challengeId: call1.challenge.challengeId,
          verifiedByGateway: true,
        },
        {
          step: "Tx 3",
          label: "Agent SEP-41 transfer_from() for MCP csv_reconcile_diff",
          operation: "transfer_from",
          txHash: call2.paymentReceipt.txHash,
          ledger: call2.paymentReceipt.ledger,
          explorerUrl: call2.paymentReceipt.explorerUrl,
          from: principal.publicKey(),
          spender: agent.publicKey(),
          to: merchant.publicKey(),
          amountStroops: call2.paymentReceipt.amountStroops,
          amountXlm: formatStroopsToXlm(call2.paymentReceipt.amountStroops),
          toolName: "csv_reconcile_diff",
          challengeId: call2.challenge.challengeId,
          verifiedByGateway: true,
        },
        {
          step: "Tx 4",
          label: "Principal SEP-41 revoke() kill-switch (allowance -> 0)",
          operation: "revoke",
          txHash: revokeRes.txHash,
          ledger: revokeRes.ledger,
          explorerUrl: revokeRes.explorerUrl,
          from: principal.publicKey(),
          spender: agent.publicKey(),
          amountStroops: "0",
          amountXlm: "0.0000000",
          expirationLedger: revokeRes.expirationLedger,
        },
      ],
      securityChecks: {
        unpaidReturns402: {
          passed: true,
          httpStatus: unpaidRes.status,
          challengeId: unpaidJson.x402.challengeId,
        },
        replayProtection: {
          passed: true,
          replayedTxHash: call1.paymentReceipt.txHash,
          httpStatus: replayRes.status,
          errorCode: replayErrorCode,
        },
        revocationFailClosed: {
          passed: allowanceAfterRevoke === 0n && revocationBlockedCode === "ALLOWANCE_REVOKED_OR_ZERO",
          revokeTxHash: revokeRes.txHash,
          remainingAllowanceStroops: allowanceAfterRevoke.toString(),
          blockedReason: revocationBlockedCode,
        },
      },
      toolOutputs: [
        {
          toolName: "json_schema_audit",
          txHash: call1.paymentReceipt.txHash,
          outputSummary: {
            valid: call1.toolOutput.valid,
            errorCount: call1.toolOutput.errorCount,
            checkedPaths: call1.toolOutput.checkedPaths,
          },
        },
        {
          toolName: "csv_reconcile_diff",
          txHash: call2.paymentReceipt.txHash,
          outputSummary: {
            summary: call2.toolOutput.summary,
            numericDrift: call2.toolOutput.numericDrift,
          },
        },
      ],
    };

    const outDir = path.join(PROJECT_ROOT, "docs");
    await mkdir(outDir, { recursive: true });
    const outPath = path.join(outDir, "TESTNET_PROOF.json");
    await writeFile(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");

    console.log(`\nSaved live Stellar Testnet proof to: ${outPath}`);
    console.log("=== ALL LIVE STELLAR TESTNET CHECKS PASSED ===");
  } finally {
    await gateway.close();
  }
}

main().catch((err) => {
  console.error("Live Stellar Testnet demo failed:", err);
  process.exit(1);
});
