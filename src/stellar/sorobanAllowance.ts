import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  Keypair,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import type { TxVerificationResult, VerificationExpectation } from "../types.js";
import {
  DEFAULT_FRIENDBOT_URL,
  DEFAULT_NETWORK_PASSPHRASE,
  DEFAULT_TESTNET_RPC_URL,
  getNativeXlmContractId,
  stellarExpertTxUrl,
} from "./config.js";
import {
  type InspectedTransaction,
  inspectSorobanTransactionResponse,
  verifySorobanTransferFromResponse,
} from "./txVerification.js";

export interface SorobanClientOptions {
  rpcUrl?: string;
  networkPassphrase?: string;
  friendbotUrl?: string;
  assetContractId?: string;
}

export interface SubmittedTxResult {
  txHash: string;
  ledger: number;
  createdAt?: number;
  explorerUrl: string;
}

export interface ApproveAllowanceParams {
  fromKeypair: Keypair;
  spenderPublicKey: string;
  amountStroops: bigint;
  expirationLedger?: number;
  expirationLedgerOffset?: number;
}

export interface ApproveAllowanceResult extends SubmittedTxResult {
  from: string;
  spender: string;
  amountStroops: bigint;
  expirationLedger: number;
}

export interface TransferFromParams {
  spenderKeypair: Keypair;
  fromPublicKey: string;
  toPublicKey: string;
  amountStroops: bigint;
}

export interface TransferFromResult extends SubmittedTxResult {
  spender: string;
  from: string;
  to: string;
  amountStroops: bigint;
}

export interface PaymentVerifier {
  verifyTransferFromTransaction(
    txHash: string,
    expectation: VerificationExpectation
  ): Promise<TxVerificationResult>;
  allowance?(fromPublicKey: string, spenderPublicKey: string): Promise<bigint>;
  inspectTransaction?(txHash: string): Promise<InspectedTransaction>;
}

const READONLY_SIMULATION_SOURCE =
  "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

function toBigInt(value: unknown): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") return BigInt(Math.trunc(value));
  if (typeof value === "string") return BigInt(value);
  throw new Error(`Expected bigint-compatible ScVal result, got ${typeof value}`);
}

export class SorobanAllowanceClient implements PaymentVerifier {
  public readonly rpcUrl: string;
  public readonly networkPassphrase: string;
  public readonly friendbotUrl: string;
  public readonly assetContractId: string;
  private readonly server: rpc.Server;
  private readonly contract: Contract;

  constructor(options: SorobanClientOptions = {}) {
    this.rpcUrl = options.rpcUrl ?? DEFAULT_TESTNET_RPC_URL;
    this.networkPassphrase = options.networkPassphrase ?? DEFAULT_NETWORK_PASSPHRASE;
    this.friendbotUrl = options.friendbotUrl ?? DEFAULT_FRIENDBOT_URL;
    this.assetContractId =
      options.assetContractId ?? getNativeXlmContractId(this.networkPassphrase);
    this.server = new rpc.Server(this.rpcUrl);
    this.contract = new Contract(this.assetContractId);
  }

  public async getLatestLedger(): Promise<{ sequence: number; closeTime?: number }> {
    const latest = await this.server.getLatestLedger();
    return { sequence: latest.sequence };
  }

  public async fundAccountWithFriendbot(publicKey: string): Promise<{ funded: boolean; alreadyFunded: boolean }> {
    const url = `${this.friendbotUrl}?addr=${encodeURIComponent(publicKey)}`;
    const response = await fetch(url);
    if (response.ok) {
      return { funded: true, alreadyFunded: false };
    }
    const bodyText = await response.text();
    if (response.status === 400 && bodyText.includes("createAccountAlreadyExist")) {
      return { funded: true, alreadyFunded: true };
    }
    throw new Error(`Friendbot funding failed for ${publicKey} (HTTP ${response.status}): ${bodyText}`);
  }

  public async balance(accountPublicKey: string): Promise<bigint> {
    const op = this.contract.call("balance", new Address(accountPublicKey).toScVal());
    const retval = await this.simulateReadOnly(op, accountPublicKey);
    return toBigInt(scValToNative(retval));
  }

  public async allowance(fromPublicKey: string, spenderPublicKey: string): Promise<bigint> {
    const op = this.contract.call(
      "allowance",
      new Address(fromPublicKey).toScVal(),
      new Address(spenderPublicKey).toScVal()
    );
    const retval = await this.simulateReadOnly(op, fromPublicKey);
    return toBigInt(scValToNative(retval));
  }

  public async approve(params: ApproveAllowanceParams): Promise<ApproveAllowanceResult> {
    if (params.amountStroops < 0n) {
      throw new Error("SEP-41 allowance amountStroops cannot be negative.");
    }

    let expirationLedger = params.expirationLedger;
    if (expirationLedger === undefined) {
      const latest = await this.getLatestLedger();
      const offset = params.expirationLedgerOffset ?? 2000;
      expirationLedger = latest.sequence + offset;
    }

    const op = this.contract.call(
      "approve",
      new Address(params.fromKeypair.publicKey()).toScVal(),
      new Address(params.spenderPublicKey).toScVal(),
      nativeToScVal(params.amountStroops, { type: "i128" }),
      nativeToScVal(expirationLedger, { type: "u32" })
    );

    const submitted = await this.submitSignedOperation(params.fromKeypair, op);
    return {
      ...submitted,
      from: params.fromKeypair.publicKey(),
      spender: params.spenderPublicKey,
      amountStroops: params.amountStroops,
      expirationLedger,
    };
  }

  public async revoke(params: {
    fromKeypair: Keypair;
    spenderPublicKey: string;
  }): Promise<ApproveAllowanceResult> {
    return this.approve({
      fromKeypair: params.fromKeypair,
      spenderPublicKey: params.spenderPublicKey,
      amountStroops: 0n,
      expirationLedgerOffset: 100,
    });
  }

  public async transferFrom(params: TransferFromParams): Promise<TransferFromResult> {
    if (params.amountStroops <= 0n) {
      throw new Error("SEP-41 transfer_from amountStroops must be positive.");
    }

    const op = this.contract.call(
      "transfer_from",
      new Address(params.spenderKeypair.publicKey()).toScVal(),
      new Address(params.fromPublicKey).toScVal(),
      new Address(params.toPublicKey).toScVal(),
      nativeToScVal(params.amountStroops, { type: "i128" })
    );

    const submitted = await this.submitSignedOperation(params.spenderKeypair, op);
    return {
      ...submitted,
      spender: params.spenderKeypair.publicKey(),
      from: params.fromPublicKey,
      to: params.toPublicKey,
      amountStroops: params.amountStroops,
    };
  }

  public async verifyTransferFromTransaction(
    txHash: string,
    expectation: VerificationExpectation
  ): Promise<TxVerificationResult> {
    try {
      const txResponse = await this.server.getTransaction(txHash);
      return verifySorobanTransferFromResponse(txHash, txResponse, expectation);
    } catch (err) {
      return {
        valid: false,
        code: "RPC_ERROR",
        reason: `Soroban RPC getTransaction failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  public async inspectTransaction(txHash: string): Promise<InspectedTransaction> {
    const txResponse = await this.server.getTransaction(txHash);
    return inspectSorobanTransactionResponse(txHash, txResponse);
  }

  private async simulateReadOnly(
    operation: xdr.Operation,
    preferredSource?: string
  ): Promise<xdr.ScVal> {
    let sourceAccount: Account;
    try {
      if (preferredSource) {
        const loaded = await this.server.getAccount(preferredSource);
        sourceAccount = new Account(loaded.accountId(), loaded.sequenceNumber());
      } else {
        sourceAccount = new Account(READONLY_SIMULATION_SOURCE, "0");
      }
    } catch {
      sourceAccount = new Account(READONLY_SIMULATION_SOURCE, "0");
    }

    const tx = new TransactionBuilder(sourceAccount, {
      fee: BASE_FEE,
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(operation)
      .setTimeout(30)
      .build();

    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) {
      throw new Error(`Soroban read-only simulation failed: ${sim.error}`);
    }
    if (!sim.result?.retval) {
      throw new Error("Soroban read-only simulation returned no retval.");
    }
    return sim.result.retval;
  }

  private async submitSignedOperation(
    signerKeypair: Keypair,
    operation: xdr.Operation
  ): Promise<SubmittedTxResult> {
    const account = await this.server.getAccount(signerKeypair.publicKey());

    const builtTx = new TransactionBuilder(account, {
      fee: String(Number(BASE_FEE) * 10),
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(operation)
      .setTimeout(60)
      .build();

    const preparedTx = await this.server.prepareTransaction(builtTx);
    preparedTx.sign(signerKeypair);

    const sendRes = await this.server.sendTransaction(preparedTx);
    if (sendRes.status === "ERROR") {
      throw new Error(
        `Soroban sendTransaction rejected: ${JSON.stringify(sendRes.errorResult ?? sendRes)}`
      );
    }

    const txHash = sendRes.hash;
    const deadline = Date.now() + 45_000;

    while (Date.now() < deadline) {
      const txStatus = await this.server.getTransaction(txHash);
      if (txStatus.status === rpc.Api.GetTransactionStatus.SUCCESS) {
        return {
          txHash,
          ledger: txStatus.ledger,
          createdAt: txStatus.createdAt,
          explorerUrl: stellarExpertTxUrl(txHash),
        };
      }
      if (txStatus.status === rpc.Api.GetTransactionStatus.FAILED) {
        throw new Error(`Soroban transaction ${txHash} FAILED on-chain.`);
      }
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }

    throw new Error(`Timed out waiting for Stellar transaction ${txHash} confirmation.`);
  }
}
