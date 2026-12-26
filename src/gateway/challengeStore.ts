import { createHash, randomBytes } from "node:crypto";
import { formatStroopsToXlm } from "../stellar/config.js";
import type { SorobanTransferProof, X402Challenge } from "../types.js";

export interface StoredChallenge {
  challenge: X402Challenge;
  expiresAtMs: number;
  consumedByTxHash?: string;
}

export interface GatewayReceipt {
  challengeId: string;
  toolName: string;
  verifiedAt: string;
  proof: SorobanTransferProof;
}

function canonicalizeValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    sorted[key] = canonicalizeValue((value as Record<string, unknown>)[key]);
  }
  return sorted;
}

export function computeToolDigest(
  toolName: string,
  args: Record<string, unknown>
): string {
  const canonical = JSON.stringify({
    name: toolName,
    arguments: canonicalizeValue(args),
  });
  return createHash("sha256").update(canonical).digest("hex");
}

export class ChallengeConflictError extends Error {
  public readonly code: "TX_REPLAY_DETECTED" | "CHALLENGE_ALREADY_CONSUMED";

  constructor(
    code: "TX_REPLAY_DETECTED" | "CHALLENGE_ALREADY_CONSUMED",
    message: string
  ) {
    super(message);
    this.name = "ChallengeConflictError";
    this.code = code;
  }
}

export class ChallengeStore {
  private readonly challenges = new Map<string, StoredChallenge>();
  private readonly consumedTxHashes = new Map<string, GatewayReceipt>();
  private readonly receipts: GatewayReceipt[] = [];

  public issueChallenge(params: {
    toolName: string;
    toolDigest: string;
    amountStroops: bigint;
    payTo: string;
    assetContractId: string;
    rpcUrl: string;
    ttlMs: number;
    nowMs?: number;
  }): X402Challenge {
    const now = params.nowMs ?? Date.now();
    const expiresAtMs = now + params.ttlMs;
    const challengeId = `og_${randomBytes(12).toString("hex")}`;

    const challenge: X402Challenge = {
      version: "1",
      scheme: "stellar-soroban-sep41",
      network: "stellar:testnet",
      rpcUrl: params.rpcUrl,
      assetCode: "XLM",
      assetContractId: params.assetContractId,
      payTo: params.payTo,
      amountStroops: params.amountStroops.toString(),
      amountXlm: formatStroopsToXlm(params.amountStroops),
      challengeId,
      toolName: params.toolName,
      toolDigest: params.toolDigest,
      issuedAt: new Date(now).toISOString(),
      expiresAt: new Date(expiresAtMs).toISOString(),
      method: "transfer_from",
    };

    this.challenges.set(challengeId, {
      challenge,
      expiresAtMs,
    });

    return challenge;
  }

  public getChallenge(challengeId: string): StoredChallenge | undefined {
    return this.challenges.get(challengeId);
  }

  public isTxConsumed(txHash: string): boolean {
    return this.consumedTxHashes.has(txHash.toLowerCase());
  }

  public getConsumedReceipt(txHash: string): GatewayReceipt | undefined {
    return this.consumedTxHashes.get(txHash.toLowerCase());
  }

  public consume(
    challengeId: string,
    proof: SorobanTransferProof,
    nowMs: number = Date.now()
  ): GatewayReceipt {
    const stored = this.challenges.get(challengeId);
    if (!stored) {
      throw new Error(`Challenge ${challengeId} not found.`);
    }
    const normalizedHash = proof.txHash.toLowerCase();
    if (this.consumedTxHashes.has(normalizedHash)) {
      throw new ChallengeConflictError(
        "TX_REPLAY_DETECTED",
        `Replay rejected: transaction ${proof.txHash} has already been redeemed.`
      );
    }
    if (stored.consumedByTxHash) {
      throw new ChallengeConflictError(
        "CHALLENGE_ALREADY_CONSUMED",
        `Challenge "${challengeId}" was already settled by another transaction.`
      );
    }

    stored.consumedByTxHash = normalizedHash;
    const receipt: GatewayReceipt = {
      challengeId,
      toolName: stored.challenge.toolName,
      verifiedAt: new Date(nowMs).toISOString(),
      proof,
    };
    this.consumedTxHashes.set(normalizedHash, receipt);
    this.receipts.unshift(receipt);
    if (this.receipts.length > 200) {
      this.receipts.length = 200;
    }
    return receipt;
  }

  public listReceipts(): GatewayReceipt[] {
    return [...this.receipts];
  }
}
