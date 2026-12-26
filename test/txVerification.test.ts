import {
  Account,
  Address,
  Asset,
  BASE_FEE,
  Contract,
  Keypair,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  xdr,
} from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { getNativeXlmContractId } from "../src/stellar/config.js";
import { verifySorobanTransferFromResponse } from "../src/stellar/txVerification.js";

const VALID_TX_HASH = "a".repeat(64);
const NATIVE_SAC = getNativeXlmContractId(Networks.TESTNET);

function buildTransferFromEnvelope(params: {
  contractId: string;
  method?: string;
  spender: string;
  from: string;
  to: string;
  amountStroops: bigint;
}): xdr.TransactionEnvelope {
  const source = new Account(params.spender, "100");
  const contract = new Contract(params.contractId);
  const method = params.method ?? "transfer_from";

  const op =
    method === "transfer_from"
      ? contract.call(
          "transfer_from",
          new Address(params.spender).toScVal(),
          new Address(params.from).toScVal(),
          new Address(params.to).toScVal(),
          nativeToScVal(params.amountStroops, { type: "i128" })
        )
      : contract.call(
          method,
          new Address(params.from).toScVal(),
          new Address(params.to).toScVal(),
          nativeToScVal(params.amountStroops, { type: "i128" })
        );

  const tx = new TransactionBuilder(source, {
    fee: BASE_FEE,
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(op)
    .setTimeout(30)
    .build();

  return tx.toEnvelope();
}

function buildTransferContractEvent(params: {
  contractId: string;
  from: string;
  to: string;
  amountStroops: bigint;
  useCap67Map?: boolean;
}): xdr.ContractEvent {
  const dataScVal = params.useCap67Map
    ? nativeToScVal(
        { amount: params.amountStroops, to_muxed_id: null },
        {
          type: {
            amount: ["symbol", "i128"],
            to_muxed_id: ["symbol", "void"],
          },
        }
      )
    : nativeToScVal(params.amountStroops, { type: "i128" });

  return new xdr.ContractEvent({
    ext: new xdr.ExtensionPoint(0),
    contractId: StrKey.decodeContract(params.contractId) as unknown as xdr.Hash,
    type: xdr.ContractEventType.contract(),
    body: new xdr.ContractEventBody(
      0,
      new xdr.ContractEventV0({
        topics: [
          nativeToScVal("transfer", { type: "symbol" }),
          new Address(params.from).toScVal(),
          new Address(params.to).toScVal(),
          nativeToScVal("native", { type: "string" }),
        ],
        data: dataScVal,
      })
    ),
  });
}

function mockSuccessTxResponse(
  envelopeXdr: xdr.TransactionEnvelope,
  contractEvents: xdr.ContractEvent[] = []
): rpc.Api.GetTransactionResponse {
  return {
    status: rpc.Api.GetTransactionStatus.SUCCESS,
    latestLedger: 6_500_100,
    latestLedgerCloseTime: 1_798_300_000,
    oldestLedger: 6_400_000,
    oldestLedgerCloseTime: 1_798_000_000,
    txHash: VALID_TX_HASH,
    ledger: 6_500_042,
    createdAt: 1_798_299_500,
    applicationOrder: 1,
    feeBump: false,
    envelopeXdr,
    resultXdr: {} as xdr.TransactionResult,
    resultMetaXdr: {} as xdr.TransactionMeta,
    events: {
      transactionEventsXdr: [],
      contractEventsXdr: contractEvents.length > 0 ? [contractEvents] : [],
    },
  } as unknown as rpc.Api.GetSuccessfulTransactionResponse;
}

describe("Soroban SEP-41 Transaction Verification", () => {
  const principal = Keypair.random().publicKey();
  const agent = Keypair.random().publicKey();
  const merchant = Keypair.random().publicKey();
  const attacker = Keypair.random().publicKey();

  it("verifies a valid SEP-41 transfer_from with corroborating contract event", () => {
    const env = buildTransferFromEnvelope({
      contractId: NATIVE_SAC,
      spender: agent,
      from: principal,
      to: merchant,
      amountStroops: 500_000n,
    });
    const ev = buildTransferContractEvent({
      contractId: NATIVE_SAC,
      from: principal,
      to: merchant,
      amountStroops: 500_000n,
    });

    const result = verifySorobanTransferFromResponse(
      VALID_TX_HASH,
      mockSuccessTxResponse(env, [ev]),
      {
        assetContractId: NATIVE_SAC,
        payTo: merchant,
        minAmountStroops: 500_000n,
        expectedPayer: principal,
        expectedSpender: agent,
      }
    );

    expect(result.valid).toBe(true);
    if (result.valid) {
      expect(result.proof.verifiedVia).toBe("soroban-rpc-event+invocation");
      expect(result.proof.amountStroops).toBe("500000");
      expect(result.proof.ledger).toBe(6_500_042);
      expect(result.proof.to).toBe(merchant);
    }
  });

  it("supports CAP-67 map-encoded transfer event data and overpayments", () => {
    const env = buildTransferFromEnvelope({
      contractId: NATIVE_SAC,
      spender: agent,
      from: principal,
      to: merchant,
      amountStroops: 750_000n,
    });
    const ev = buildTransferContractEvent({
      contractId: NATIVE_SAC,
      from: principal,
      to: merchant,
      amountStroops: 750_000n,
      useCap67Map: true,
    });

    const result = verifySorobanTransferFromResponse(
      VALID_TX_HASH,
      mockSuccessTxResponse(env, [ev]),
      {
        assetContractId: NATIVE_SAC,
        payTo: merchant,
        minAmountStroops: 500_000n,
      }
    );

    expect(result.valid).toBe(true);
    if (result.valid) {
      expect(result.proof.verifiedVia).toBe("soroban-rpc-event+invocation");
      expect(result.proof.amountStroops).toBe("750000");
    }
  });

  it("rejects malformed txHash, NOT_FOUND, and FAILED transactions", () => {
    const notFound = {
      status: rpc.Api.GetTransactionStatus.NOT_FOUND,
    } as rpc.Api.GetTransactionResponse;
    const failed = {
      status: rpc.Api.GetTransactionStatus.FAILED,
    } as rpc.Api.GetTransactionResponse;

    const badHash = verifySorobanTransferFromResponse("not-a-hash", notFound, {
      assetContractId: NATIVE_SAC,
      payTo: merchant,
      minAmountStroops: 500_000n,
    });
    expect(badHash.valid).toBe(false);
    if (!badHash.valid) expect(badHash.code).toBe("INVALID_TX_HASH");

    const nfRes = verifySorobanTransferFromResponse(VALID_TX_HASH, notFound, {
      assetContractId: NATIVE_SAC,
      payTo: merchant,
      minAmountStroops: 500_000n,
    });
    expect(nfRes.valid).toBe(false);
    if (!nfRes.valid) expect(nfRes.code).toBe("TX_NOT_FOUND");

    const failRes = verifySorobanTransferFromResponse(VALID_TX_HASH, failed, {
      assetContractId: NATIVE_SAC,
      payTo: merchant,
      minAmountStroops: 500_000n,
    });
    expect(failRes.valid).toBe(false);
    if (!failRes.valid) expect(failRes.code).toBe("TX_NOT_SUCCESS");
  });

  it("rejects wrong contract ID, wrong method, wrong recipient, wrong payer, and underpayment", () => {
    const fakeContractId = StrKey.encodeContract(Buffer.alloc(32, 7));

    // Wrong contract
    const wrongContractEnv = buildTransferFromEnvelope({
      contractId: fakeContractId,
      spender: agent,
      from: principal,
      to: merchant,
      amountStroops: 500_000n,
    });
    const r1 = verifySorobanTransferFromResponse(
      VALID_TX_HASH,
      mockSuccessTxResponse(wrongContractEnv),
      { assetContractId: NATIVE_SAC, payTo: merchant, minAmountStroops: 500_000n }
    );
    expect(r1.valid).toBe(false);
    if (!r1.valid) expect(r1.code).toBe("WRONG_CONTRACT");

    // Wrong method (transfer instead of transfer_from)
    const wrongMethodEnv = buildTransferFromEnvelope({
      contractId: NATIVE_SAC,
      method: "transfer",
      spender: agent,
      from: principal,
      to: merchant,
      amountStroops: 500_000n,
    });
    const r2 = verifySorobanTransferFromResponse(
      VALID_TX_HASH,
      mockSuccessTxResponse(wrongMethodEnv),
      { assetContractId: NATIVE_SAC, payTo: merchant, minAmountStroops: 500_000n }
    );
    expect(r2.valid).toBe(false);
    if (!r2.valid) expect(r2.code).toBe("WRONG_METHOD");

    // Wrong recipient
    const wrongRecipientEnv = buildTransferFromEnvelope({
      contractId: NATIVE_SAC,
      spender: agent,
      from: principal,
      to: attacker,
      amountStroops: 500_000n,
    });
    const r3 = verifySorobanTransferFromResponse(
      VALID_TX_HASH,
      mockSuccessTxResponse(wrongRecipientEnv),
      { assetContractId: NATIVE_SAC, payTo: merchant, minAmountStroops: 500_000n }
    );
    expect(r3.valid).toBe(false);
    if (!r3.valid) expect(r3.code).toBe("WRONG_RECIPIENT");

    // Wrong payer
    const validEnv = buildTransferFromEnvelope({
      contractId: NATIVE_SAC,
      spender: agent,
      from: principal,
      to: merchant,
      amountStroops: 500_000n,
    });
    const r4 = verifySorobanTransferFromResponse(
      VALID_TX_HASH,
      mockSuccessTxResponse(validEnv),
      {
        assetContractId: NATIVE_SAC,
        payTo: merchant,
        minAmountStroops: 500_000n,
        expectedPayer: attacker,
      }
    );
    expect(r4.valid).toBe(false);
    if (!r4.valid) expect(r4.code).toBe("WRONG_PAYER");

    // Underpayment
    const underpayEnv = buildTransferFromEnvelope({
      contractId: NATIVE_SAC,
      spender: agent,
      from: principal,
      to: merchant,
      amountStroops: 499_999n,
    });
    const r5 = verifySorobanTransferFromResponse(
      VALID_TX_HASH,
      mockSuccessTxResponse(underpayEnv),
      { assetContractId: NATIVE_SAC, payTo: merchant, minAmountStroops: 500_000n }
    );
    expect(r5.valid).toBe(false);
    if (!r5.valid) expect(r5.code).toBe("INSUFFICIENT_AMOUNT");
  });

  it("rejects non-Soroban classic payment transactions", () => {
    const source = new Account(agent, "100");
    const classicTx = new TransactionBuilder(source, {
      fee: BASE_FEE,
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(
        Operation.payment({
          destination: merchant,
          asset: Asset.native(),
          amount: "1",
        })
      )
      .setTimeout(30)
      .build();

    const res = verifySorobanTransferFromResponse(
      VALID_TX_HASH,
      mockSuccessTxResponse(classicTx.toEnvelope()),
      { assetContractId: NATIVE_SAC, payTo: merchant, minAmountStroops: 500_000n }
    );
    expect(res.valid).toBe(false);
    if (!res.valid) expect(res.code).toBe("NO_TRANSFER_FOUND");
  });

  it("rejects when emitted SEP-41 contract event does not corroborate invocation", () => {
    const env = buildTransferFromEnvelope({
      contractId: NATIVE_SAC,
      spender: agent,
      from: principal,
      to: merchant,
      amountStroops: 500_000n,
    });
    const mismatchedEv = buildTransferContractEvent({
      contractId: NATIVE_SAC,
      from: principal,
      to: attacker,
      amountStroops: 500_000n,
    });

    const res = verifySorobanTransferFromResponse(
      VALID_TX_HASH,
      mockSuccessTxResponse(env, [mismatchedEv]),
      {
        assetContractId: NATIVE_SAC,
        payTo: merchant,
        minAmountStroops: 500_000n,
      }
    );
    expect(res.valid).toBe(false);
    if (!res.valid) expect(res.code).toBe("WRONG_RECIPIENT");
  });
});
