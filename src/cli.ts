#!/usr/bin/env node
import { Keypair } from "@stellar/stellar-sdk";
import {
  DEFAULT_TESTNET_RPC_URL,
  getNativeXlmContractId,
} from "./stellar/config.js";
import { startOrbitGateServer } from "./gateway/server.js";

async function main(): Promise<void> {
  const host = process.env.ORBITGATE_HOST ?? "127.0.0.1";
  const port = Number(process.env.ORBITGATE_PORT ?? "4020");
  const rpcUrl = process.env.STELLAR_RPC_URL ?? DEFAULT_TESTNET_RPC_URL;
  const challengeTtlMs = Number(process.env.ORBITGATE_CHALLENGE_TTL_MS ?? "300000");

  let payTo = process.env.ORBITGATE_MERCHANT_ADDRESS?.trim();
  if (!payTo) {
    // Demo fallback: generate an ephemeral public recipient address without exposing any secret key
    payTo = Keypair.random().publicKey();
  }

  const running = await startOrbitGateServer({
    host,
    port,
    payTo,
    rpcUrl,
    challengeTtlMs,
  });

  console.log("OrbitGate Stellar x402 MCP Gateway listening:");
  console.log(`  Dashboard:       ${running.url}/dashboard`);
  console.log(`  MCP Endpoint:    ${running.url}/mcp`);
  console.log(`  Health:          ${running.url}/health`);
  console.log(`  Native XLM SAC:  ${getNativeXlmContractId()}`);
  console.log(`  Merchant PayTo:  ${payTo}`);
  console.log(`  Soroban RPC:     ${rpcUrl}`);
}

main().catch((err) => {
  console.error("Failed to start OrbitGate Gateway:", err);
  process.exit(1);
});
