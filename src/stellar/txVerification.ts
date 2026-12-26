import { Address, StrKey, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import type {
  SorobanTransferProof,
  TxVerificationResult,
  VerificationExpectation,
} from "../types.js";
import { stellarExpertTxUrl } from "./config.js";

export interface DecodedContractInvocation {
  contractId: string;
  method: string;
  args: unknown[];
}

export interface DecodedTransferEvent {
  contractId: string;
  from: string;
  to: string;
  amountStroops: bigint;
  assetLabel?: string;
}

export interface InspectedTransaction {
  txHash: string;
  status: string;
  ledger?: number;
  createdAt?: number;
  explorerUrl: string;
  invocations: DecodedContractInvocation[];
  transferEvents: DecodedTransferEvent[];
}

const TX_HASH_REGEX = /^[0-9a-f]{64}$/i;

function toBigIntAmount(value: unknown): bigint | null {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isInteger(value)) return BigInt(value);
  if (typeof value === "string" && /^-?\d+$/.test(value)) return BigInt(value);
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    if ("amount" in rec) {
      return toBigIntAmount(rec.amount);
    }
  }
  return null;
}

function extractOperationsFromEnvelope(envelope: xdr.TransactionEnvelope): xdr.Operation[] {
  const sw = envelope.switch().name;
  if (sw === "envelopeTypeTx") {
    return envelope.v1().tx().operations();
  }
  if (sw === "envelopeTypeTxV0") {
    return envelope.v0().tx().operations();
  }
  if (sw === "envelopeTypeTxFeeBump") {
    const inner = envelope.feeBump().tx().innerTx();
    if (inner.switch().name === "envelopeTypeTx") {
      return inner.v1().tx().operations();
    }
  }
  return [];
}

export function extractContractInvocations(
  envelope: xdr.TransactionEnvelope
): DecodedContractInvocation[] {
  const invocations: DecodedContractInvocation[] = [];
  const ops = extractOperationsFromEnvelope(envelope);

  for (const op of ops) {
    const body = op.body();
    if (body.switch().name !== "invokeHostFunction") continue;
    const hf = body.invokeHostFunctionOp().hostFunction();
    if (hf.switch().name !== "hostFunctionTypeInvokeContract") continue;

    const invokeArgs = hf.invokeContract();
    const contractId = Address.fromScAddress(invokeArgs.contractAddress()).toString();
    const method = invokeArgs.functionName().toString();
    const args = invokeArgs.args().map((arg) => scValToNative(arg));

    invocations.push({ contractId, method, args });
  }

  return invocations;
}

function decodeSingleContractEvent(ev: xdr.ContractEvent): DecodedTransferEvent | null {
  const rawContractId = ev.contractId();
  if (!rawContractId) return null;
  if (ev.type().name !== "contract") return null;

  const contractId = StrKey.encodeContract(
    Buffer.from(rawContractId as unknown as Uint8Array)
  );
  const body = ev.body();
  if (body.switch() !== 0) return null;

  const v0 = body.v0();
  const topics = v0.topics().map((t) => scValToNative(t));
  if (topics.length < 3) return null;
  if (topics[0] !== "transfer") return null;

  const from = typeof topics[1] === "string" ? topics[1] : null;
  const to = typeof topics[2] === "string" ? topics[2] : null;
  if (!from || !to) return null;

  const dataNative = scValToNative(v0.data());
  const amountStroops = toBigIntAmount(dataNative);
  if (amountStroops === null) return null;

  const assetLabel = typeof topics[3] === "string" ? topics[3] : undefined;
  return {
    contractId,
    from,
    to,
    amountStroops,
    ...(assetLabel ? { assetLabel } : {}),
  };
}

export function extractTransferEvents(
  contractEventsXdr?: xdr.ContractEvent[][],
  resultMetaXdr?: xdr.TransactionMeta
): DecodedTransferEvent[] {
  const rawEvents: xdr.ContractEvent[] = [];

  if (Array.isArray(contractEventsXdr)) {
    for (const opEvents of contractEventsXdr) {
      if (Array.isArray(opEvents)) {
        rawEvents.push(...opEvents);
      }
    }
  }

  if (rawEvents.length === 0 && resultMetaXdr) {
    try {
      const metaSwitch = resultMetaXdr.switch();
      if (metaSwitch === 3) {
        const sorobanMeta = resultMetaXdr.v3().sorobanMeta();
        if (sorobanMeta) {
          rawEvents.push(...sorobanMeta.events());
        }
      } else if (metaSwitch === 4) {
        const v4 = resultMetaXdr.v4();
        for (const opMeta of v4.operations()) {
          rawEvents.push(...opMeta.events());
        }
      }
    } catch {
      // Ignore unsupported meta version structures; top-level events are preferred.
    }
  }

  const decoded: DecodedTransferEvent[] = [];
  for (const ev of rawEvents) {
    try {
      const parsed = decodeSingleContractEvent(ev);
      if (parsed) decoded.push(parsed);
    } catch {
      // Skip non-standard or undecodable contract events.
    }
  }
  return decoded;
}

export function inspectSorobanTransactionResponse(
  txHash: string,
  txResponse: rpc.Api.GetTransactionResponse
): InspectedTransaction {
  const base: InspectedTransaction = {
    txHash,
    status: txResponse.status,
    explorerUrl: stellarExpertTxUrl(txHash),
    invocations: [],
    transferEvents: [],
  };

  if (txResponse.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
    return base;
  }

  const success = txResponse as rpc.Api.GetSuccessfulTransactionResponse;
  return {
    ...base,
    ledger: success.ledger,
    createdAt: success.createdAt,
    invocations: extractContractInvocations(success.envelopeXdr),
    transferEvents: extractTransferEvents(
      success.events?.contractEventsXdr,
      success.resultMetaXdr
    ),
  };
}

export function verifySorobanTransferFromResponse(
  txHash: string,
  txResponse: rpc.Api.GetTransactionResponse,
  expectation: VerificationExpectation
): TxVerificationResult {
  if (!TX_HASH_REGEX.test(txHash)) {
    return {
      valid: false,
      code: "INVALID_TX_HASH",
      reason: `Transaction hash "${txHash}" must be a 64-character hex string.`,
    };
  }

  if (txResponse.status === rpc.Api.GetTransactionStatus.NOT_FOUND) {
    return {
      valid: false,
      code: "TX_NOT_FOUND",
      reason: `Transaction ${txHash} was not found on Stellar Soroban RPC.`,
    };
  }

  if (txResponse.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
    return {
      valid: false,
      code: "TX_NOT_SUCCESS",
      reason: `Transaction ${txHash} status is ${txResponse.status}, expected SUCCESS.`,
    };
  }

  const successTx = txResponse as rpc.Api.GetSuccessfulTransactionResponse;

  let invocations: DecodedContractInvocation[];
  let transferEvents: DecodedTransferEvent[];
  try {
    invocations = extractContractInvocations(successTx.envelopeXdr);
    transferEvents = extractTransferEvents(
      successTx.events?.contractEventsXdr,
      successTx.resultMetaXdr
    );
  } catch (err) {
    return {
      valid: false,
      code: "INVALID_XDR",
      reason: `Failed to decode Soroban transaction XDR: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (invocations.length === 0) {
    return {
      valid: false,
      code: "NO_TRANSFER_FOUND",
      reason: "Transaction does not contain any Soroban invokeHostFunction contract invocation.",
    };
  }

  const sameContract = invocations.filter(
    (inv) => inv.contractId === expectation.assetContractId
  );
  if (sameContract.length === 0) {
    return {
      valid: false,
      code: "WRONG_CONTRACT",
      reason: `Expected Native XLM SAC contract ${expectation.assetContractId}, found ${invocations
        .map((i) => i.contractId)
        .join(", ")}.`,
    };
  }

  const transferFromCalls = sameContract.filter(
    (inv) => inv.method === "transfer_from" && inv.args.length >= 4
  );
  if (transferFromCalls.length === 0) {
    return {
      valid: false,
      code: "WRONG_METHOD",
      reason: `Expected SEP-41 "transfer_from" invocation, found: ${sameContract
        .map((i) => i.method)
        .join(", ")}.`,
    };
  }

  let bestMismatch: { code: "WRONG_RECIPIENT" | "WRONG_PAYER" | "WRONG_SPENDER" | "INSUFFICIENT_AMOUNT"; reason: string } | null = null;

  for (const call of transferFromCalls) {
    const spender = typeof call.args[0] === "string" ? call.args[0] : "";
    const from = typeof call.args[1] === "string" ? call.args[1] : "";
    const to = typeof call.args[2] === "string" ? call.args[2] : "";
    const amount = toBigIntAmount(call.args[3]);

    if (to !== expectation.payTo) {
      bestMismatch = {
        code: "WRONG_RECIPIENT",
        reason: `Transfer recipient ${to} does not match required gateway payTo ${expectation.payTo}.`,
      };
      continue;
    }

    if (expectation.expectedPayer && from !== expectation.expectedPayer) {
      bestMismatch = {
        code: "WRONG_PAYER",
        reason: `Transfer payer (from) ${from} does not match declared payer ${expectation.expectedPayer}.`,
      };
      continue;
    }

    if (expectation.expectedSpender && spender !== expectation.expectedSpender) {
      bestMismatch = {
        code: "WRONG_SPENDER",
        reason: `Transfer spender ${spender} does not match declared spender ${expectation.expectedSpender}.`,
      };
      continue;
    }

    if (amount === null || amount < expectation.minAmountStroops) {
      bestMismatch = {
        code: "INSUFFICIENT_AMOUNT",
        reason: `Transferred amount ${amount?.toString() ?? "invalid"} stroops is below required ${expectation.minAmountStroops.toString()} stroops.`,
      };
      continue;
    }

    const matchingEvent = transferEvents.find(
      (ev) =>
        ev.contractId === expectation.assetContractId &&
        ev.from === from &&
        ev.to === to &&
        ev.amountStroops >= expectation.minAmountStroops
    );

    if (transferEvents.length > 0 && !matchingEvent) {
      bestMismatch = {
        code: "WRONG_RECIPIENT",
        reason: "Emitted SEP-41 contract transfer events do not corroborate the transfer_from arguments.",
      };
      continue;
    }

    const proof: SorobanTransferProof = {
      txHash,
      ledger: successTx.ledger,
      createdAt: successTx.createdAt,
      contractId: expectation.assetContractId,
      method: "transfer_from",
      spender,
      from,
      to,
      amountStroops: (matchingEvent ? matchingEvent.amountStroops : amount).toString(),
      explorerUrl: stellarExpertTxUrl(txHash),
      verifiedVia: matchingEvent ? "soroban-rpc-event+invocation" : "soroban-rpc-invocation",
    };

    return { valid: true, proof };
  }

  return {
    valid: false,
    code: bestMismatch?.code ?? "NO_TRANSFER_FOUND",
    reason:
      bestMismatch?.reason ??
      "No matching SEP-41 transfer_from invocation satisfied payment requirements.",
  };
}
