# AGENTS.md — OrbitGate (`stellar-x402-mcp`)

Instructions for AI judges and coding agents. Full details: [README.md](README.md#how-to-run).

## What this is
An HTTP x402-metered MCP server on **Stellar Testnet**. A Principal grants an AI agent a capped, expiring
SEP-41 allowance on the native XLM Stellar Asset Contract (`CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`);
the agent pays per MCP tool call with `transfer_from`; the gateway verifies the tx on Soroban RPC before returning output.

## Requirements
- Node.js >= 20, npm, outbound HTTPS to Stellar Testnet endpoints.
- No secrets, wallet or `.env` needed. All env vars are optional (see README "Environment variables").

## Commands
```bash
npm install
npm run typecheck && npm run build && npm test   # offline; RPC is mocked in tests
npm run verify:proof    # read-only: re-verify the 4 committed testnet txs (no keys, spends nothing)
npm run demo:testnet    # THE demo: live end-to-end run on testnet with ephemeral Friendbot accounts
npm start               # gateway + dashboard at http://127.0.0.1:4020/dashboard
```
Expected: `npm test` all green; `verify:proof` prints `ALL 4 TESTNET TRANSACTIONS VERIFIED`;
`demo:testnet` ends with `=== ALL LIVE STELLAR TESTNET CHECKS PASSED ===` and overwrites
`docs/TESTNET_PROOF.json` (restore with `git checkout docs/TESTNET_PROOF.json`).

## Committed testnet proof
| Step | Operation | Tx |
| --- | --- | --- |
| Tx 1 | `approve` 0.2 XLM | https://stellar.expert/explorer/testnet/tx/7e838090abafd904928f47e5d53ea763c48e4a6db89e839e1a207876d50e07c5 |
| Tx 2 | `transfer_from` 0.05 XLM (`json_schema_audit`) | https://stellar.expert/explorer/testnet/tx/9e4032432567cbddf3f119780f6bf90bade185d2889984dd842bcc74e7f38450 |
| Tx 3 | `transfer_from` 0.075 XLM (`csv_reconcile_diff`) | https://stellar.expert/explorer/testnet/tx/63eb106815b4f586fa095452cda491746ce71608867d65d5d3e8d91eb26cf514 |
| Tx 4 | `revoke` (`approve` → 0) | https://stellar.expert/explorer/testnet/tx/a706c4074879d448cad45ed4516c37d4fe066875c5d601e939511216d6b6a9d0 |

## Real vs. mocked
Live: SAC invocations, Soroban RPC verification in `npm start` / `demo:testnet`. Mocked: the payment verifier in
`npm test` only. Limitations (testnet only, no custom contract, in-memory replay store, minimal HTTP-only MCP
transport, not audited): see README "What's real vs. mocked / Known limitations".

## Code map
- `src/stellar/` — SEP-41 client (`sorobanAllowance.ts`) and XDR/event verifier (`txVerification.ts`)
- `src/gateway/` — x402 + MCP JSON-RPC server, challenge/replay store
- `src/agent/x402AgentClient.ts` — budget-capped, fail-closed agent client
- `src/tools/` — the 3 metered deterministic tools
- `scripts/` — live demo and read-only proof verifier
