import { readFile } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_NETWORK_ID,
  DEFAULT_TESTNET_RPC_URL,
  formatStroopsToXlm,
  getNativeXlmContractId,
} from "../stellar/config.js";
import {
  type PaymentVerifier,
  SorobanAllowanceClient,
} from "../stellar/sorobanAllowance.js";
import { getRegisteredTool, listMcpTools } from "../tools/registry.js";
import type {
  McpJsonRpcRequest,
  X402PaymentHeader,
} from "../types.js";
import {
  ChallengeConflictError,
  ChallengeStore,
  type GatewayReceipt,
  computeToolDigest,
} from "./challengeStore.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "../..");

export interface OrbitGateServerOptions {
  payTo: string;
  rpcUrl?: string;
  assetContractId?: string;
  challengeTtlMs?: number;
  verifier?: PaymentVerifier;
  nowFn?: () => number;
  proofFilePath?: string;
  dashboardHtmlPath?: string;
}

export interface RunningOrbitGateServer {
  server: http.Server;
  url: string;
  port: number;
  challengeStore: ChallengeStore;
  close: () => Promise<void>;
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders: Record<string, string> = {}
): void {
  const payload = JSON.stringify(
    body,
    (_key, value) => (typeof value === "bigint" ? value.toString() : value),
    2
  );
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, X-Payment",
    "Access-Control-Expose-Headers": "X-Payment-Required, X-Payment-Response, WWW-Authenticate",
    ...extraHeaders,
  });
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  const maxBytes = 1_048_576; // 1 MiB safety limit

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > maxBytes) {
      throw new Error("Request body exceeds 1 MiB limit.");
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

function parsePaymentHeader(rawHeader: string): X402PaymentHeader | null {
  const trimmed = rawHeader.trim();
  if (!trimmed) return null;

  const candidates = [trimmed];
  if (!trimmed.startsWith("{")) {
    try {
      candidates.push(Buffer.from(trimmed, "base64").toString("utf8"));
    } catch {
      // Ignore invalid base64
    }
  }

  for (const text of candidates) {
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      if (
        parsed &&
        typeof parsed.txHash === "string" &&
        typeof parsed.challengeId === "string" &&
        typeof parsed.payer === "string" &&
        typeof parsed.spender === "string"
      ) {
        return {
          txHash: parsed.txHash.trim(),
          challengeId: parsed.challengeId.trim(),
          payer: parsed.payer.trim(),
          spender: parsed.spender.trim(),
        };
      }
    } catch {
      // Try next candidate
    }
  }
  return null;
}

export function createOrbitGateApp(options: OrbitGateServerOptions): {
  handler: http.RequestListener;
  challengeStore: ChallengeStore;
  verifier: PaymentVerifier;
  assetContractId: string;
  rpcUrl: string;
} {
  const rpcUrl = options.rpcUrl ?? DEFAULT_TESTNET_RPC_URL;
  const assetContractId = options.assetContractId ?? getNativeXlmContractId();
  const challengeTtlMs = options.challengeTtlMs ?? 300_000;
  const nowFn = options.nowFn ?? (() => Date.now());
  const challengeStore = new ChallengeStore();
  const verifier: PaymentVerifier =
    options.verifier ??
    new SorobanAllowanceClient({
      rpcUrl,
      assetContractId,
    });

  const proofFilePath =
    options.proofFilePath ?? path.join(PROJECT_ROOT, "docs", "TESTNET_PROOF.json");
  const dashboardHtmlPath =
    options.dashboardHtmlPath ?? path.join(PROJECT_ROOT, "web", "index.html");

  const handler: http.RequestListener = async (req, res) => {
    try {
      if (req.method === "OPTIONS") {
        res.writeHead(204, {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, X-Payment",
          "Access-Control-Expose-Headers": "X-Payment-Required, X-Payment-Response",
        });
        res.end();
        return;
      }

      const url = new URL(req.url ?? "/", "http://127.0.0.1");

      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/dashboard")) {
        try {
          const html = await readFile(dashboardHtmlPath, "utf8");
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(html);
        } catch {
          sendJson(res, 404, { error: "Dashboard HTML not found" });
        }
        return;
      }

      if (req.method === "GET" && url.pathname === "/health") {
        sendJson(res, 200, {
          status: "ok",
          service: "OrbitGate Stellar x402 MCP Gateway",
          network: DEFAULT_NETWORK_ID,
          rpcUrl,
          assetContractId,
          payTo: options.payTo,
          tools: listMcpTools().map((t) => ({
            name: t.name,
            amountStroops: t.pricing.amountStroops,
            amountXlm: t.pricing.amountXlm,
          })),
          verifiedPaymentCount: challengeStore.listReceipts().length,
        });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/receipts") {
        sendJson(res, 200, {
          count: challengeStore.listReceipts().length,
          receipts: challengeStore.listReceipts(),
        });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/proof") {
        try {
          const raw = await readFile(proofFilePath, "utf8");
          res.writeHead(200, {
            "Content-Type": "application/json; charset=utf-8",
            "Access-Control-Allow-Origin": "*",
          });
          res.end(raw);
        } catch {
          sendJson(res, 404, {
            error: "No live Testnet proof generated yet. Run `npm run demo:testnet`.",
          });
        }
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/allowance") {
        const from = url.searchParams.get("from")?.trim() ?? "";
        const spender = url.searchParams.get("spender")?.trim() ?? "";
        if (!from || !spender) {
          sendJson(res, 400, {
            error: "Query parameters 'from' and 'spender' are required.",
          });
          return;
        }
        if (!verifier.allowance) {
          sendJson(res, 501, {
            error: "Live allowance queries are not supported by the active verifier.",
          });
          return;
        }
        try {
          const allowanceStroops = await verifier.allowance(from, spender);
          sendJson(res, 200, {
            network: DEFAULT_NETWORK_ID,
            assetContractId,
            from,
            spender,
            allowanceStroops: allowanceStroops.toString(),
            allowanceXlm: formatStroopsToXlm(allowanceStroops),
            checkedAt: new Date(nowFn()).toISOString(),
          });
        } catch (err) {
          sendJson(res, 502, {
            error: "Failed to query Soroban SEP-41 allowance",
            detail: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/verify-tx") {
        let body: Record<string, unknown>;
        try {
          body = (await readJsonBody(req)) as Record<string, unknown>;
        } catch {
          sendJson(res, 400, { error: "Invalid JSON body." });
          return;
        }
        const txHash = typeof body.txHash === "string" ? body.txHash.trim() : "";
        if (!txHash) {
          sendJson(res, 400, { error: "Missing required 'txHash' field." });
          return;
        }
        const expectedPayTo =
          typeof body.expectedPayTo === "string" && body.expectedPayTo.trim()
            ? body.expectedPayTo.trim()
            : undefined;
        const minAmountStroops =
          typeof body.minAmountStroops === "string" && /^\d+$/.test(body.minAmountStroops)
            ? BigInt(body.minAmountStroops)
            : 1n;

        const inspected = verifier.inspectTransaction
          ? await verifier.inspectTransaction(txHash)
          : undefined;

        const verification = expectedPayTo
          ? await verifier.verifyTransferFromTransaction(txHash, {
              assetContractId,
              payTo: expectedPayTo,
              minAmountStroops,
            })
          : undefined;

        sendJson(res, 200, {
          txHash,
          assetContractId,
          inspected,
          verification,
          consumedByGateway: challengeStore.isTxConsumed(txHash),
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/mcp") {
        let rpcReq: McpJsonRpcRequest;
        try {
          rpcReq = (await readJsonBody(req)) as McpJsonRpcRequest;
        } catch {
          sendJson(res, 400, {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Parse error: invalid JSON body." },
          });
          return;
        }

        if (!rpcReq || rpcReq.jsonrpc !== "2.0" || typeof rpcReq.method !== "string") {
          sendJson(res, 400, {
            jsonrpc: "2.0",
            id: rpcReq?.id ?? null,
            error: { code: -32600, message: "Invalid Request: expected JSON-RPC 2.0 envelope." },
          });
          return;
        }

        if (rpcReq.method === "initialize") {
          sendJson(res, 200, {
            jsonrpc: "2.0",
            id: rpcReq.id ?? null,
            result: {
              protocolVersion: "2025-03-26",
              serverInfo: {
                name: "orbitgate-stellar-x402-mcp",
                version: "1.0.0",
              },
              capabilities: {
                tools: { listChanged: false },
                x402: {
                  scheme: "stellar-soroban-sep41",
                  network: DEFAULT_NETWORK_ID,
                  assetContractId,
                  payTo: options.payTo,
                },
              },
            },
          });
          return;
        }

        if (rpcReq.method === "tools/list") {
          sendJson(res, 200, {
            jsonrpc: "2.0",
            id: rpcReq.id ?? null,
            result: {
              tools: listMcpTools(),
            },
          });
          return;
        }

        if (rpcReq.method === "tools/call") {
          const params = (rpcReq.params ?? {}) as Record<string, unknown>;
          const toolName = typeof params.name === "string" ? params.name : "";
          const toolArgs =
            params.arguments &&
            typeof params.arguments === "object" &&
            !Array.isArray(params.arguments)
              ? (params.arguments as Record<string, unknown>)
              : {};

          const tool = getRegisteredTool(toolName);
          if (!tool) {
            sendJson(res, 404, {
              jsonrpc: "2.0",
              id: rpcReq.id ?? null,
              error: {
                code: -32601,
                message: `Unknown MCP tool "${toolName}".`,
              },
            });
            return;
          }

          const toolDigest = computeToolDigest(tool.name, toolArgs);
          const rawPaymentHeader = req.headers["x-payment"];
          const paymentHeaderStr = Array.isArray(rawPaymentHeader)
            ? rawPaymentHeader[0]
            : rawPaymentHeader;

          if (!paymentHeaderStr) {
            const challenge = challengeStore.issueChallenge({
              toolName: tool.name,
              toolDigest,
              amountStroops: tool.priceStroops,
              payTo: options.payTo,
              assetContractId,
              rpcUrl,
              ttlMs: challengeTtlMs,
              nowMs: nowFn(),
            });

            sendJson(
              res,
              402,
              {
                jsonrpc: "2.0",
                id: rpcReq.id ?? null,
                error: {
                  code: 402,
                  message: "Payment Required: settle via Stellar Soroban SEP-41 transfer_from",
                  data: {
                    code: "PAYMENT_REQUIRED",
                    x402: challenge,
                  },
                },
                x402: challenge,
              },
              {
                "X-Payment-Required": JSON.stringify(challenge),
                "WWW-Authenticate": `x402 scheme="${challenge.scheme}", network="${challenge.network}", challengeId="${challenge.challengeId}"`,
              }
            );
            return;
          }

          const payment = parsePaymentHeader(paymentHeaderStr);
          if (!payment) {
            sendJson(res, 400, {
              jsonrpc: "2.0",
              id: rpcReq.id ?? null,
              error: {
                code: 400,
                message:
                  "Malformed X-Payment header. Expected JSON with { txHash, challengeId, payer, spender }.",
                data: { code: "INVALID_PAYMENT_HEADER" },
              },
            });
            return;
          }

          // Strict single-use replay protection checked FIRST
          if (challengeStore.isTxConsumed(payment.txHash)) {
            sendJson(res, 409, {
              jsonrpc: "2.0",
              id: rpcReq.id ?? null,
              error: {
                code: 409,
                message: `Replay rejected: transaction ${payment.txHash} has already been redeemed.`,
                data: {
                  code: "TX_REPLAY_DETECTED",
                  txHash: payment.txHash,
                },
              },
            });
            return;
          }

          const stored = challengeStore.getChallenge(payment.challengeId);
          if (!stored) {
            sendJson(res, 404, {
              jsonrpc: "2.0",
              id: rpcReq.id ?? null,
              error: {
                code: 404,
                message: `Unknown x402 challengeId "${payment.challengeId}".`,
                data: { code: "CHALLENGE_NOT_FOUND" },
              },
            });
            return;
          }

          if (stored.consumedByTxHash) {
            sendJson(res, 409, {
              jsonrpc: "2.0",
              id: rpcReq.id ?? null,
              error: {
                code: 409,
                message: `Challenge "${payment.challengeId}" was already settled by another transaction.`,
                data: { code: "CHALLENGE_ALREADY_CONSUMED" },
              },
            });
            return;
          }

          if (nowFn() > stored.expiresAtMs) {
            sendJson(res, 410, {
              jsonrpc: "2.0",
              id: rpcReq.id ?? null,
              error: {
                code: 410,
                message: `Challenge "${payment.challengeId}" expired at ${stored.challenge.expiresAt}.`,
                data: { code: "CHALLENGE_EXPIRED" },
              },
            });
            return;
          }

          if (
            stored.challenge.toolName !== tool.name ||
            stored.challenge.toolDigest !== toolDigest
          ) {
            sendJson(res, 400, {
              jsonrpc: "2.0",
              id: rpcReq.id ?? null,
              error: {
                code: 400,
                message:
                  "Payment challenge does not match requested MCP tool or argument digest.",
                data: {
                  code: "TOOL_DIGEST_MISMATCH",
                  expectedTool: stored.challenge.toolName,
                  receivedTool: tool.name,
                },
              },
            });
            return;
          }

          const verification = await verifier.verifyTransferFromTransaction(
            payment.txHash,
            {
              assetContractId: stored.challenge.assetContractId,
              payTo: stored.challenge.payTo,
              minAmountStroops: BigInt(stored.challenge.amountStroops),
              expectedPayer: payment.payer,
              expectedSpender: payment.spender,
            }
          );

          if (!verification.valid) {
            sendJson(res, 402, {
              jsonrpc: "2.0",
              id: rpcReq.id ?? null,
              error: {
                code: 402,
                message: `On-chain Soroban payment verification failed: ${verification.reason}`,
                data: {
                  code: verification.code,
                  reason: verification.reason,
                  x402: stored.challenge,
                },
              },
            });
            return;
          }

          let receipt: GatewayReceipt;
          try {
            receipt = challengeStore.consume(
              payment.challengeId,
              verification.proof,
              nowFn()
            );
          } catch (err) {
            if (err instanceof ChallengeConflictError) {
              sendJson(res, 409, {
                jsonrpc: "2.0",
                id: rpcReq.id ?? null,
                error: {
                  code: 409,
                  message: err.message,
                  data: {
                    code: err.code,
                    txHash: payment.txHash,
                  },
                },
              });
              return;
            }
            throw err;
          }

          let toolOutput: unknown;
          try {
            toolOutput = tool.execute(toolArgs);
          } catch (err) {
            sendJson(res, 400, {
              jsonrpc: "2.0",
              id: rpcReq.id ?? null,
              error: {
                code: -32602,
                message: `Tool execution error: ${err instanceof Error ? err.message : String(err)}`,
                data: { paymentReceipt: receipt.proof },
              },
            });
            return;
          }

          sendJson(
            res,
            200,
            {
              jsonrpc: "2.0",
              id: rpcReq.id ?? null,
              result: {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify(toolOutput, null, 2),
                  },
                ],
                structuredContent: toolOutput,
                paymentReceipt: receipt.proof,
              },
            },
            {
              "X-Payment-Response": JSON.stringify(receipt.proof),
            }
          );
          return;
        }

        sendJson(res, 404, {
          jsonrpc: "2.0",
          id: rpcReq.id ?? null,
          error: {
            code: -32601,
            message: `Unsupported JSON-RPC method "${rpcReq.method}".`,
          },
        });
        return;
      }

      sendJson(res, 404, { error: `Route ${req.method} ${url.pathname} not found.` });
    } catch (err) {
      sendJson(res, 500, {
        error: "Internal Server Error",
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  };

  return { handler, challengeStore, verifier, assetContractId, rpcUrl };
}

export async function startOrbitGateServer(
  options: OrbitGateServerOptions & { host?: string; port?: number }
): Promise<RunningOrbitGateServer> {
  const { handler, challengeStore } = createOrbitGateApp(options);
  const server = http.createServer(handler);
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 0;

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  const url = `http://${host}:${actualPort}`;

  return {
    server,
    url,
    port: actualPort,
    challengeStore,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
