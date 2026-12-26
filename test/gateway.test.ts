import { Keypair } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it } from "vitest";
import {
  type RunningOrbitGateServer,
  startOrbitGateServer,
} from "../src/gateway/server.js";
import { getNativeXlmContractId, stellarExpertTxUrl } from "../src/stellar/config.js";
import type { PaymentVerifier } from "../src/stellar/sorobanAllowance.js";
import type { TxVerificationResult, VerificationExpectation, X402Challenge } from "../src/types.js";

const NATIVE_SAC = getNativeXlmContractId();

describe("OrbitGate HTTP x402 + MCP Gateway Server", () => {
  let running: RunningOrbitGateServer | null = null;

  afterEach(async () => {
    if (running) {
      await running.close();
      running = null;
    }
  });

  const principal = Keypair.random().publicKey();
  const agent = Keypair.random().publicKey();
  const merchant = Keypair.random().publicKey();

  function createMockVerifier(
    overrideFn?: (txHash: string, exp: VerificationExpectation) => TxVerificationResult
  ): PaymentVerifier {
    return {
      async verifyTransferFromTransaction(txHash, expectation) {
        if (overrideFn) return overrideFn(txHash, expectation);
        return {
          valid: true,
          proof: {
            txHash,
            ledger: 6_500_123,
            contractId: expectation.assetContractId,
            method: "transfer_from",
            spender: expectation.expectedSpender ?? agent,
            from: expectation.expectedPayer ?? principal,
            to: expectation.payTo,
            amountStroops: expectation.minAmountStroops.toString(),
            explorerUrl: stellarExpertTxUrl(txHash),
            verifiedVia: "soroban-rpc-event+invocation",
          },
        };
      },
      async allowance() {
        return 1_500_000n;
      },
      async inspectTransaction(txHash) {
        return {
          txHash,
          status: "SUCCESS",
          ledger: 6_500_123,
          explorerUrl: stellarExpertTxUrl(txHash),
          invocations: [
            {
              contractId: NATIVE_SAC,
              method: "transfer_from",
              args: [agent, principal, merchant, 350_000n],
            },
          ],
          transferEvents: [
            {
              contractId: NATIVE_SAC,
              from: principal,
              to: merchant,
              amountStroops: 350_000n,
              assetLabel: "native",
            },
          ],
        };
      },
    };
  }

  it("serves health, dashboard, initialize, tools/list, unpaid 402, paid 200, and blocks 409 replays", async () => {
    running = await startOrbitGateServer({
      payTo: merchant,
      verifier: createMockVerifier(),
    });

    const health = await fetch(`${running.url}/health`).then((r) => r.json());
    expect(health.status).toBe("ok");
    expect(health.assetContractId).toBe(NATIVE_SAC);

    const dash = await fetch(`${running.url}/dashboard`);
    expect(dash.status).toBe(200);
    expect(await dash.text()).toContain("OrbitGate");

    const listRes = await fetch(`${running.url}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(listRes.status).toBe(200);
    const listJson = await listRes.json();
    expect(listJson.result.tools).toHaveLength(3);

    // 1. Unpaid call returns HTTP 402 with X-Payment-Required header & body
    const callPayload = {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "markdown_table_extract",
        arguments: { markdown: "| a | b |\n| --- | --- |\n| 1 | true |" },
      },
    };

    const unpaidRes = await fetch(`${running.url}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(callPayload),
    });
    expect(unpaidRes.status).toBe(402);
    const headerChallenge = JSON.parse(
      unpaidRes.headers.get("x-payment-required") ?? "{}"
    ) as X402Challenge;
    expect(headerChallenge.scheme).toBe("stellar-soroban-sep41");
    expect(headerChallenge.payTo).toBe(merchant);
    expect(headerChallenge.amountStroops).toBe("350000");

    // 2. Paid retry succeeds with HTTP 200 and X-Payment-Response
    const txHash1 = "1".repeat(64);
    const paidRes = await fetch(`${running.url}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Payment": JSON.stringify({
          txHash: txHash1,
          challengeId: headerChallenge.challengeId,
          payer: principal,
          spender: agent,
        }),
      },
      body: JSON.stringify(callPayload),
    });
    expect(paidRes.status).toBe(200);
    expect(paidRes.headers.get("x-payment-response")).toContain(txHash1);
    const paidJson = await paidRes.json();
    expect(paidJson.result.structuredContent.tableCount).toBe(1);
    expect(paidJson.result.structuredContent.tables[0].rows[0]).toEqual({ a: 1, b: true });

    // 3. Replaying txHash1 on a brand-new challenge is rejected with HTTP 409
    const fresh402 = await fetch(`${running.url}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(callPayload),
    }).then((r) => r.json());

    const replayRes = await fetch(`${running.url}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Payment": JSON.stringify({
          txHash: txHash1,
          challengeId: fresh402.x402.challengeId,
          payer: principal,
          spender: agent,
        }),
      },
      body: JSON.stringify(callPayload),
    });
    expect(replayRes.status).toBe(409);
    const replayJson = await replayRes.json();
    expect(replayJson.error.data.code).toBe("TX_REPLAY_DETECTED");

    // 4. Allowance and verify-tx API endpoints work
    const allowRes = await fetch(
      `${running.url}/api/allowance?from=${principal}&spender=${agent}`
    ).then((r) => r.json());
    expect(allowRes.allowanceStroops).toBe("1500000");

    const verifyApiRes = await fetch(`${running.url}/api/verify-tx`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ txHash: txHash1, expectedPayTo: merchant }),
    }).then((r) => r.json());
    expect(verifyApiRes.consumedByGateway).toBe(true);
    expect(verifyApiRes.verification.valid).toBe(true);
  });

  it("rejects expired challenges (410), tool digest tampering (400), and invalid on-chain proofs (402)", async () => {
    let nowMs = 1_800_000_000_000;
    running = await startOrbitGateServer({
      payTo: merchant,
      challengeTtlMs: 10_000,
      nowFn: () => nowMs,
      verifier: createMockVerifier((txHash) => {
        if (txHash === "9".repeat(64)) {
          return {
            valid: false,
            code: "INSUFFICIENT_AMOUNT",
            reason: "Underpaid by 100000 stroops",
          };
        }
        return {
          valid: true,
          proof: {
            txHash,
            ledger: 6_500_200,
            contractId: NATIVE_SAC,
            method: "transfer_from",
            spender: agent,
            from: principal,
            to: merchant,
            amountStroops: "350000",
            explorerUrl: stellarExpertTxUrl(txHash),
            verifiedVia: "soroban-rpc-event+invocation",
          },
        };
      }),
    });

    const cheapReq = {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "markdown_table_extract",
        arguments: { markdown: "| k |\n| --- |\n| v |" },
      },
    };
    const ch1 = (
      await fetch(`${running.url}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(cheapReq),
      }).then((r) => r.json())
    ).x402 as X402Challenge;

    // Tamper: try using cheap challengeId on an expensive tool
    const tamperRes = await fetch(`${running.url}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Payment": JSON.stringify({
          txHash: "2".repeat(64),
          challengeId: ch1.challengeId,
          payer: principal,
          spender: agent,
        }),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "csv_reconcile_diff",
          arguments: { baselineCsv: "id\n1", candidateCsv: "id\n2", keyColumn: "id" },
        },
      }),
    });
    expect(tamperRes.status).toBe(400);
    expect((await tamperRes.json()).error.data.code).toBe("TOOL_DIGEST_MISMATCH");

    // Verifier failure (underpayment) returns 402 with INSUFFICIENT_AMOUNT
    const underpayRes = await fetch(`${running.url}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Payment": JSON.stringify({
          txHash: "9".repeat(64),
          challengeId: ch1.challengeId,
          payer: principal,
          spender: agent,
        }),
      },
      body: JSON.stringify(cheapReq),
    });
    expect(underpayRes.status).toBe(402);
    expect((await underpayRes.json()).error.data.code).toBe("INSUFFICIENT_AMOUNT");

    // Advance time past TTL -> 410 CHALLENGE_EXPIRED
    nowMs += 20_000;
    const expiredRes = await fetch(`${running.url}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Payment": JSON.stringify({
          txHash: "3".repeat(64),
          challengeId: ch1.challengeId,
          payer: principal,
          spender: agent,
        }),
      },
      body: JSON.stringify(cheapReq),
    });
    expect(expiredRes.status).toBe(410);
    expect((await expiredRes.json()).error.data.code).toBe("CHALLENGE_EXPIRED");
  });

  it("returns 409 (not 500) on concurrent duplicate txHash race during async RPC verification", async () => {
    running = await startOrbitGateServer({
      payTo: merchant,
      verifier: {
        async verifyTransferFromTransaction(txHash, expectation) {
          await new Promise((resolve) => setTimeout(resolve, 40));
          return {
            valid: true,
            proof: {
              txHash,
              ledger: 6_500_300,
              contractId: expectation.assetContractId,
              method: "transfer_from",
              spender: agent,
              from: principal,
              to: merchant,
              amountStroops: expectation.minAmountStroops.toString(),
              explorerUrl: stellarExpertTxUrl(txHash),
              verifiedVia: "soroban-rpc-event+invocation",
            },
          };
        },
      },
    });

    const reqBody = {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "markdown_table_extract",
        arguments: { markdown: "| x |\n| --- |\n| 1 |" },
      },
    };
    const [c1, c2] = await Promise.all([
      fetch(`${running.url}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(reqBody),
      }).then((r) => r.json()),
      fetch(`${running.url}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(reqBody),
      }).then((r) => r.json()),
    ]);

    const raceTxHash = "7".repeat(64);
    const [r1, r2] = await Promise.all([
      fetch(`${running.url}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Payment": JSON.stringify({
            txHash: raceTxHash,
            challengeId: c1.x402.challengeId,
            payer: principal,
            spender: agent,
          }),
        },
        body: JSON.stringify(reqBody),
      }),
      fetch(`${running.url}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Payment": JSON.stringify({
            txHash: raceTxHash,
            challengeId: c2.x402.challengeId,
            payer: principal,
            spender: agent,
          }),
        },
        body: JSON.stringify(reqBody),
      }),
    ]);

    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);
  });
});
