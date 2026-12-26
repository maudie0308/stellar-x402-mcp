import { Asset, Networks } from "@stellar/stellar-sdk";
import type { StellarNetworkId } from "../types.js";

export const STROOPS_PER_XLM = 10_000_000n;

export const DEFAULT_TESTNET_RPC_URL = "https://soroban-testnet.stellar.org";
export const DEFAULT_FRIENDBOT_URL = "https://friendbot.stellar.org";
export const DEFAULT_NETWORK_ID: StellarNetworkId = "stellar:testnet";
export const DEFAULT_NETWORK_PASSPHRASE = Networks.TESTNET;

export function getNativeXlmContractId(
  networkPassphrase: string = DEFAULT_NETWORK_PASSPHRASE
): string {
  return Asset.native().contractId(networkPassphrase);
}

export function formatStroopsToXlm(stroops: bigint | string): string {
  const val = typeof stroops === "string" ? BigInt(stroops) : stroops;
  const negative = val < 0n;
  const abs = negative ? -val : val;
  const whole = abs / STROOPS_PER_XLM;
  const frac = (abs % STROOPS_PER_XLM).toString().padStart(7, "0");
  return `${negative ? "-" : ""}${whole}.${frac}`;
}

export function xlmToStroops(xlm: number | string): bigint {
  const str = typeof xlm === "number" ? xlm.toFixed(7) : xlm.trim();
  if (!/^-?\d+(\.\d{1,7})?$/.test(str)) {
    throw new Error(`Invalid XLM amount: "${xlm}" (max 7 decimal places)`);
  }
  const negative = str.startsWith("-");
  const clean = negative ? str.slice(1) : str;
  const [wholePart, fracPart = ""] = clean.split(".");
  const stroops =
    BigInt(wholePart) * STROOPS_PER_XLM + BigInt(fracPart.padEnd(7, "0"));
  return negative ? -stroops : stroops;
}

export function stellarExpertTxUrl(txHash: string): string {
  return `https://stellar.expert/explorer/testnet/tx/${txHash}`;
}

export function stellarExpertAccountUrl(publicKey: string): string {
  return `https://stellar.expert/explorer/testnet/account/${publicKey}`;
}

export function stellarExpertContractUrl(contractId: string): string {
  return `https://stellar.expert/explorer/testnet/contract/${contractId}`;
}
