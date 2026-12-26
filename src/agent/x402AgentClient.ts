import { Keypair } from "@stellar/stellar-sdk";
import { formatStroopsToXlm, getNativeXlmContractId } from "../stellar/config.js";
import type {
  TransferFromParams,
  TransferFromResult,
} from "../stellar/sorobanAllowance.js";
import type {
  AgentAuditReceipt,
  McpToolDefinition,
  SorobanTransferProof,
  X402Challenge,
  X402PaymentHeader,
} from "../types.js";

export type AgentBudgetErrorCode =
  | "LOCAL_CALL_CEILING_EXCEEDED"
  | "ALLOWANCE_REVOKED_OR_ZERO"
  | "INSUFFICIENT_ONCHAIN_ALLOWANCE"
  | "UNEXPECTED_ASSET_CONTRACT"
  | "UNSUPPORTED_PAYMENT_SCHEME"
  | "PAYMENT_REJECTED_BY_GATEWAY";

export class AgentBudgetError extends Error {
  public readonly code: AgentBudgetErrorCode;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: AgentBudgetErrorCode,
    message: string,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = "AgentBudgetError";
    this.code = code;
    this.details = details;
  }
}

export interface AgentSorobanBackend {
  assetContractId: string;
  allowance(fromPublicKey: string, spenderPublicKey: string): Promise<bigint>;
  transferFrom(params: TransferFromParams): Promise<TransferFromResult>;
}

export interface X402AgentClientOptions {
  gatewayUrl: string;
  principalPublicKey: string;
  agentKeypair: Keypair;
  soroban: AgentSorobanBackend;
  maxStroopsPerCall: bigint;
  expectedAssetContractId?: string;
  fetchImpl?: typeof fetch;
}

export interface PaidToolCallResult<T = unknown> {
  toolOutput: T;
  paymentReceipt: SorobanTransferProof;
  auditReceipt: AgentAuditReceipt;
  challenge: X402Challenge;
}

export class X402AgentClient {
  public readonly gatewayUrl: string;
  public readonly principalPublicKey: string;
  public readonly agentPublicKey: string;
  public readonly maxStroopsPerCall: bigint;
  private readonly agentKeypair: Keypair;
  private readonly soroban: AgentSorobanBackend;
  private readonly expectedAssetContractId: string;
  private readonly fetchImpl: typeof fetch;
  private readonly auditLog: AgentAuditReceipt[] = [];
  private requestCounter = 0;

  constructor(options: X402AgentClientOptions) {
    this.gatewayUrl = options.gatewayUrl.replace(/\/+$/, "");
    this.principalPublicKey = options.principalPublicKey;
    this.agentKeypair = options.agentKeypair;
    this.agentPublicKey = options.agentKeypair.publicKey();
    this.soroban = options.soroban;
    this.maxStroopsPerCall = options.maxStroopsPerCall;
    this.expectedAssetContractId =
      options.expectedAssetContractId ??
      options.soroban.assetContractId ??
      getNativeXlmContractId();
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  public getAuditLog(): AgentAuditReceipt[] {
    return [...this.auditLog];
  }

  public async listTools(): Promise<McpToolDefinition[]> {
    const res = await this.fetchImpl(`${this.gatewayUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++this.requestCounter,
        method: "tools/list",
      }),
    });
    if (!res.ok) {
      throw new Error(`Failed to list MCP tools (HTTP ${res.status})`);
    }
    const json = (await res.json()) as { result: { tools: McpToolDefinition[] } };
    return json.result.tools;
  }

  public async callTool<T = unknown>(
    toolName: string,
    args: Record<string, unknown>
  ): Promise<PaidToolCallResult<T>> {
    const reqId = ++this.requestCounter;
    const rpcBody = JSON.stringify({
      jsonrpc: "2.0",
      id: reqId,
      method: "tools/call",
      params: {
        name: toolName,
        arguments: args,
      },
    });

    // Step 1: Unpaid call -> expect HTTP 402 x402 payment challenge
    const initialRes = await this.fetchImpl(`${this.gatewayUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: rpcBody,
    });

    if (initialRes.status !== 402) {
      const text = await initialRes.text();
      throw new Error(
        `Expected HTTP 402 Payment Required from x402 gateway, received HTTP ${initialRes.status}: ${text}`
      );
    }

    const challenge = await this.extractChallenge(initialRes);

    // Step 2: Validate scheme & asset contract ID
    if (challenge.scheme !== "stellar-soroban-sep41") {
      throw new AgentBudgetError(
        "UNSUPPORTED_PAYMENT_SCHEME",
        `Unsupported x402 scheme "${challenge.scheme}".`
      );
    }
    if (challenge.assetContractId !== this.expectedAssetContractId) {
      throw new AgentBudgetError(
        "UNEXPECTED_ASSET_CONTRACT",
        `Gateway requested unknown asset contract ${challenge.assetContractId}, expected ${this.expectedAssetContractId}.`
      );
    }

    const requiredStroops = BigInt(challenge.amountStroops);

    // Step 3: Fail-closed local per-call ceiling check
    if (requiredStroops > this.maxStroopsPerCall) {
      throw new AgentBudgetError(
        "LOCAL_CALL_CEILING_EXCEEDED",
        `Tool "${toolName}" costs ${requiredStroops} stroops (${formatStroopsToXlm(requiredStroops)} XLM), exceeding agent local ceiling ${this.maxStroopsPerCall} stroops.`,
        {
          toolName,
          requiredStroops: requiredStroops.toString(),
          maxStroopsPerCall: this.maxStroopsPerCall.toString(),
        }
      );
    }

    // Step 4: Fail-closed LIVE on-chain Soroban SEP-41 allowance check
    const allowanceBefore = await this.soroban.allowance(
      this.principalPublicKey,
      this.agentPublicKey
    );

    if (allowanceBefore === 0n) {
      throw new AgentBudgetError(
        "ALLOWANCE_REVOKED_OR_ZERO",
        `On-chain Soroban SEP-41 allowance for agent ${this.agentPublicKey} from principal ${this.principalPublicKey} is 0 stroops (revoked or unapproved). Refusing to call "${toolName}".`,
        {
          toolName,
          allowanceStroops: "0",
          requiredStroops: requiredStroops.toString(),
        }
      );
    }

    if (allowanceBefore < requiredStroops) {
      throw new AgentBudgetError(
        "INSUFFICIENT_ONCHAIN_ALLOWANCE",
        `Remaining on-chain allowance ${allowanceBefore} stroops is less than required ${requiredStroops} stroops for "${toolName}".`,
        {
          toolName,
          allowanceStroops: allowanceBefore.toString(),
          requiredStroops: requiredStroops.toString(),
        }
      );
    }

    // Step 5: Execute real on-chain Soroban SEP-41 transfer_from signed ONLY by agent
    const transfer = await this.soroban.transferFrom({
      spenderKeypair: this.agentKeypair,
      fromPublicKey: this.principalPublicKey,
      toPublicKey: challenge.payTo,
      amountStroops: requiredStroops,
    });

    // Step 6: Retry MCP tools/call with X-Payment header
    const paymentHeader: X402PaymentHeader = {
      txHash: transfer.txHash,
      challengeId: challenge.challengeId,
      payer: this.principalPublicKey,
      spender: this.agentPublicKey,
    };

    const paidRes = await this.fetchImpl(`${this.gatewayUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Payment": JSON.stringify(paymentHeader),
      },
      body: rpcBody,
    });

    const paidJson = (await paidRes.json()) as {
      result?: {
        structuredContent: T;
        paymentReceipt: SorobanTransferProof;
      };
      error?: {
        code: number;
        message: string;
        data?: Record<string, unknown>;
      };
    };

    if (!paidRes.ok || !paidJson.result) {
      throw new AgentBudgetError(
        "PAYMENT_REJECTED_BY_GATEWAY",
        `Gateway rejected paid retry (HTTP ${paidRes.status}): ${paidJson.error?.message ?? "unknown error"}`,
        {
          httpStatus: paidRes.status,
          txHash: transfer.txHash,
          error: paidJson.error,
        }
      );
    }

    const allowanceAfter = await this.soroban.allowance(
      this.principalPublicKey,
      this.agentPublicKey
    );

    const auditReceipt: AgentAuditReceipt = {
      timestamp: new Date().toISOString(),
      toolName,
      challengeId: challenge.challengeId,
      txHash: transfer.txHash,
      ledger: transfer.ledger,
      payer: this.principalPublicKey,
      spender: this.agentPublicKey,
      payTo: challenge.payTo,
      amountStroops: requiredStroops.toString(),
      amountXlm: formatStroopsToXlm(requiredStroops),
      explorerUrl: transfer.explorerUrl,
      allowanceBeforeStroops: allowanceBefore.toString(),
      allowanceAfterStroops: allowanceAfter.toString(),
      status: "PAID_AND_EXECUTED",
    };
    this.auditLog.push(auditReceipt);

    return {
      toolOutput: paidJson.result.structuredContent,
      paymentReceipt: paidJson.result.paymentReceipt,
      auditReceipt,
      challenge,
    };
  }

  private async extractChallenge(res: Response): Promise<X402Challenge> {
    const headerVal = res.headers.get("x-payment-required");
    if (headerVal) {
      try {
        return JSON.parse(headerVal) as X402Challenge;
      } catch {
        // Fallback to JSON body
      }
    }
    const body = (await res.json()) as {
      x402?: X402Challenge;
      error?: { data?: { x402?: X402Challenge } };
    };
    const challenge = body.x402 ?? body.error?.data?.x402;
    if (!challenge) {
      throw new Error("HTTP 402 response did not contain a valid x402 challenge.");
    }
    return challenge;
  }
}
