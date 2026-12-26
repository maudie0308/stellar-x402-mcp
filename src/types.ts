export type PaymentScheme = "stellar-soroban-sep41";
export type StellarNetworkId = "stellar:testnet";

export interface X402Challenge {
  version: "1";
  scheme: PaymentScheme;
  network: StellarNetworkId;
  rpcUrl: string;
  assetCode: "XLM";
  assetContractId: string;
  payTo: string;
  amountStroops: string;
  amountXlm: string;
  challengeId: string;
  toolName: string;
  toolDigest: string;
  issuedAt: string;
  expiresAt: string;
  method: "transfer_from";
}

export interface X402PaymentHeader {
  txHash: string;
  challengeId: string;
  payer: string;
  spender: string;
}

export interface SorobanTransferProof {
  txHash: string;
  ledger: number;
  createdAt?: number;
  contractId: string;
  method: "transfer_from";
  spender: string;
  from: string;
  to: string;
  amountStroops: string;
  explorerUrl: string;
  verifiedVia: "soroban-rpc-event+invocation" | "soroban-rpc-invocation" | "soroban-rpc-event";
}

export type VerificationErrorCode =
  | "TX_NOT_FOUND"
  | "TX_NOT_SUCCESS"
  | "INVALID_TX_HASH"
  | "INVALID_XDR"
  | "WRONG_CONTRACT"
  | "WRONG_METHOD"
  | "WRONG_RECIPIENT"
  | "WRONG_PAYER"
  | "WRONG_SPENDER"
  | "INSUFFICIENT_AMOUNT"
  | "NO_TRANSFER_FOUND"
  | "RPC_ERROR";

export type TxVerificationResult =
  | { valid: true; proof: SorobanTransferProof }
  | { valid: false; code: VerificationErrorCode; reason: string };

export interface VerificationExpectation {
  assetContractId: string;
  payTo: string;
  minAmountStroops: bigint;
  expectedPayer?: string;
  expectedSpender?: string;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  pricing: {
    scheme: PaymentScheme;
    assetCode: "XLM";
    amountStroops: string;
    amountXlm: string;
  };
}

export interface McpJsonRpcRequest {
  jsonrpc: "2.0";
  id: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface McpJsonRpcSuccess {
  jsonrpc: "2.0";
  id: string | number | null;
  result: unknown;
}

export interface McpJsonRpcError {
  jsonrpc: "2.0";
  id: string | number | null;
  error: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export interface AgentAuditReceipt {
  timestamp: string;
  toolName: string;
  challengeId: string;
  txHash: string;
  ledger: number;
  payer: string;
  spender: string;
  payTo: string;
  amountStroops: string;
  amountXlm: string;
  explorerUrl: string;
  allowanceBeforeStroops: string;
  allowanceAfterStroops: string;
  status: "PAID_AND_EXECUTED";
}

export interface TestnetProofTransaction {
  step: string;
  label: string;
  operation: "approve" | "transfer_from" | "revoke";
  txHash: string;
  ledger: number;
  explorerUrl: string;
  from: string;
  spender: string;
  to?: string;
  amountStroops: string;
  amountXlm: string;
  expirationLedger?: number;
  toolName?: string;
  challengeId?: string;
  verifiedByGateway?: boolean;
}

export interface TestnetProofReport {
  project: "OrbitGate (stellar-x402-mcp)";
  generatedAt: string;
  network: StellarNetworkId;
  networkPassphrase: string;
  rpcUrl: string;
  nativeXlmSacContractId: string;
  nativeXlmSacExplorerUrl: string;
  accounts: {
    principal: { publicKey: string; explorerUrl: string; role: string };
    agent: { publicKey: string; explorerUrl: string; role: string };
    merchant: { publicKey: string; explorerUrl: string; role: string };
  };
  transactions: TestnetProofTransaction[];
  securityChecks: {
    unpaidReturns402: { passed: boolean; httpStatus: number; challengeId: string };
    replayProtection: {
      passed: boolean;
      replayedTxHash: string;
      httpStatus: number;
      errorCode: string;
    };
    revocationFailClosed: {
      passed: boolean;
      revokeTxHash: string;
      remainingAllowanceStroops: string;
      blockedReason: string;
    };
  };
  toolOutputs: Array<{
    toolName: string;
    txHash: string;
    outputSummary: Record<string, unknown>;
  }>;
}
