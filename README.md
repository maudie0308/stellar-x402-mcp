# OrbitGate (`stellar-x402-mcp`)

**Soroban SEP-41 Delegated Agent Allowances + HTTP `x402` Metered MCP Server on Stellar Testnet**

Built for **DoraHacks — Stellar Hacks: Full Orbit**.

OrbitGate solves the custody and metering problem for autonomous AI agents paying for [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) tools. Instead of giving an AI agent a funded treasury secret key or managing brittle prepaid API accounts, a human **Principal** uses Stellar's live **Native XLM Stellar Asset Contract (SEP-41)** to grant an AI **Agent** a strict, ledger-expiring on-chain spending allowance (`approve`) with an instant on-chain kill-switch (`revoke`). When the agent invokes a metered MCP tool, OrbitGate issues an **HTTP `402 Payment Required`** `x402` challenge bound to the exact tool call's SHA-256 digest; the agent pays via Soroban `transfer_from` (~5-second finality, sub-cent fees), and the gateway independently verifies both the Soroban invocation and emitted SEP-41 `transfer` contract event live against Soroban RPC before returning the tool output.

> **Status:** working end-to-end on **Stellar Testnet** (not mainnet). 4 real Soroban transactions are committed in [`docs/TESTNET_PROOF.json`](docs/TESTNET_PROOF.json) and can be re-verified with one read-only command (`npm run verify:proof`, no keys needed). See [What's real vs. mocked](#whats-real-vs-mocked--known-limitations) for honest limitations.

## Who it's for

- **AI agent developers** who want to let an autonomous agent pay for tools with a hard, per-call and total budget — without ever handing the agent a funded treasury secret key.
- **MCP tool vendors** who want metered, pay-per-call pricing settled on Stellar in ~5 seconds for fractions of a cent, instead of API keys, prepaid credits and monthly invoices.
- **Principals (humans or orgs) running agents** who need an on-chain spending cap that expires automatically and an instant on-chain kill switch (`approve(..., 0, ...)`) they control independently of the agent.

---

## Architecture

![OrbitGate Architecture](docs/architecture.svg)

### Why Stellar + Soroban SEP-41 for Agentic `x402`?
- **Zero Principal Custody**: The AI agent holds only its own gas/spender keypair (`G...`) and never sees the Principal's treasury secret key.
- **Native Protocol-Level Spend Caps & Expiry**: SEP-41 `approve(from, spender, amount, expiration_ledger)` enforces exact stroops budgets and automatic ledger expiration directly on-chain.
- **Instant Kill-Switch**: Calling `approve(from, spender, 0, ...)` revokes remaining spend authority on the next 5-second ledger; `X402AgentClient` checks live on-chain `allowance()` and fails closed immediately.
- **Independent Dual Verification + Replay Defense**: OrbitGate validates both the transaction envelope's `InvokeHostFunctionOp` (`transfer_from` on Native XLM SAC) **and** the emitted SEP-41 `transfer` contract event via `getTransaction(txHash)`, while permanently retiring every redeemed `txHash` (`HTTP 409 Conflict` on replay) and binding challenges to a canonical SHA-256 `toolDigest`.

---

## Live Stellar Testnet Verification Proof

All proof artifacts are stored in [`docs/TESTNET_PROOF.json`](docs/TESTNET_PROOF.json) and can be independently verified on Stellar Expert or directly against `https://soroban-testnet.stellar.org`.

- **Network**: `stellar:testnet` (`Test SDF Network ; September 2015`)
- **Soroban RPC**: `https://soroban-testnet.stellar.org`
- **Native XLM Stellar Asset Contract (SEP-41)**:
  [`CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`](https://stellar.expert/explorer/testnet/contract/CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC)

### Testnet Accounts (Public Addresses Only)
| Role | Public Key (`G...`) | Explorer |
| --- | --- | --- |
| **Principal** (Treasury / Approver) | `GBNP72IEJ54XY6DHTGUC7BT3L5P5V3KLUJ3ZUPOMKZDNJ2N2IF2ILML6` | [View Account](https://stellar.expert/explorer/testnet/account/GBNP72IEJ54XY6DHTGUC7BT3L5P5V3KLUJ3ZUPOMKZDNJ2N2IF2ILML6) |
| **Autonomous Agent** (Spender) | `GCCTD5NUX3MODA2IT6DXCJOIKGZF5ZKJNFY2XZLY726VGO3EUDCRYRGL` | [View Account](https://stellar.expert/explorer/testnet/account/GCCTD5NUX3MODA2IT6DXCJOIKGZF5ZKJNFY2XZLY726VGO3EUDCRYRGL) |
| **Gateway Merchant** (`payTo`) | `GALPAUZULADNCTKO6BZRO2Z37D6SNQJ6TX76A53MNAAQ4DWTIMTTUKC3` | [View Account](https://stellar.expert/explorer/testnet/account/GALPAUZULADNCTKO6BZRO2Z37D6SNQJ6TX76A53MNAAQ4DWTIMTTUKC3) |

### Verified On-Chain Soroban Transactions
| Step | SEP-41 Operation | Purpose / Metered MCP Tool | Amount | Ledger | Stellar Expert Proof |
| --- | --- | --- | ---: | ---: | --- |
| **Tx 1** | `approve` | Principal grants `0.20 XLM` delegated allowance (exp ledger `6459002`) | `0.2000000 XLM` (`2,000,000` stroops) | `#6454004` | [`7e838090…d50e07c5`](https://stellar.expert/explorer/testnet/tx/7e838090abafd904928f47e5d53ea763c48e4a6db89e839e1a207876d50e07c5) |
| **Tx 2** | `transfer_from` | Agent settles `json_schema_audit` (`402` → `transfer_from` → `200 OK`) | `0.0500000 XLM` (`500,000` stroops) | `#6454005` | [`9e403243…e7f38450`](https://stellar.expert/explorer/testnet/tx/9e4032432567cbddf3f119780f6bf90bade185d2889984dd842bcc74e7f38450) |
| **Tx 3** | `transfer_from` | Agent settles `csv_reconcile_diff` (`402` → `transfer_from` → `200 OK`) | `0.0750000 XLM` (`750,000` stroops) | `#6454006` | [`63eb1068…b26cf514`](https://stellar.expert/explorer/testnet/tx/63eb106815b4f586fa095452cda491746ce71608867d65d5d3e8d91eb26cf514) |
| **Tx 4** | `revoke` | Principal kill-switch sets allowance to `0` (`approve(..., 0, ...)`) | `0.0000000 XLM` (`0` stroops) | `#6454007` | [`a706c407…d6b6a9d0`](https://stellar.expert/explorer/testnet/tx/a706c4074879d448cad45ed4516c37d4fe066875c5d601e939511216d6b6a9d0) |

### Live Security Invariants Verified
- **Unpaid Request Gate**: Unpaid MCP `tools/call` returned **HTTP `402 Payment Required`** with `X-Payment-Required` JSON challenge (`og_80bdbe40e97d892d392c6da6`).
- **Dual On-Chain Verification**: Gateway verified both `Tx 2` and `Tx 3` live via `soroban-rpc-event+invocation` (matching Native XLM SAC contract ID, `transfer_from` args, `payTo`, `from`, `spender`, amount, and emitted SEP-41 `transfer` event).
- **Single-Use Replay Protection**: Re-submitting `Tx 2` hash on a fresh challenge returned **HTTP `409 Conflict` (`TX_REPLAY_DETECTED`)**.
- **Fail-Closed Kill-Switch**: After `Tx 4` revoked allowance to `0 stroops`, the subsequent agent call failed closed (`ALLOWANCE_REVOKED_OR_ZERO`) without submitting any transaction.

### Verify Any Transaction Directly Against Soroban RPC
```bash
curl -s -X POST https://soroban-testnet.stellar.org \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "getTransaction",
    "params": {
      "hash": "9e4032432567cbddf3f119780f6bf90bade185d2889984dd842bcc74e7f38450"
    }
  }' | jq '{status: .result.status, ledger: .result.ledger, txHash: .result.txHash}'
```

---

## Interactive Verification Dashboard

OrbitGate ships a zero-dependency web dashboard (`GET /dashboard`) displaying live Testnet proof transactions, a 5-step `x402` + SEP-41 flow visualizer, a **One-Click On-Chain Receipt Verifier** (`POST /api/verify-tx`), and a **Live Soroban SEP-41 Allowance Inspector** (`GET /api/allowance`).

### Dashboard Overview & Live Testnet Proof Ledger
![OrbitGate Verification Dashboard Overview](docs/screenshots/dashboard-overview.png)

### Live On-Chain RPC Receipt Verifier & SEP-41 Allowance Inspector
![OrbitGate Live Soroban RPC Receipt Verifier and Allowance Inspector](docs/screenshots/dashboard-full-verifier.png)

---

## Metered MCP Tools

| Tool | Description | Price (Stroops) | Price (XLM) |
| --- | --- | ---: | ---: |
| `json_schema_audit` | Deterministic JSON Schema auditor (types, required keys, bounds, regex patterns, enums, nested objects/arrays, `additionalProperties`) | `500,000` | `0.0500000 XLM` |
| `csv_reconcile_diff` | RFC-4180 CSV ledger reconciler computing added/removed/modified rows and exact numeric column drift totals | `750,000` | `0.0750000 XLM` |
| `markdown_table_extract` | Extracts GFM Markdown pipe tables with headings, column alignments, escaped pipes, and typed primitive coercion | `350,000` | `0.0350000 XLM` |

---

## How to run

### Prerequisites
- **Node.js >= 20** and npm (uses built-in `fetch`).
- Outbound HTTPS to `soroban-testnet.stellar.org`, `friendbot.stellar.org` and (for the verify fallback) `horizon-testnet.stellar.org`.
- **No wallet, no secret keys and no `.env` file are required.** The live demo generates throwaway testnet keypairs in memory and funds them from Friendbot; verify-only mode is entirely read-only.

### Setup
```bash
git clone https://github.com/maudie0308/stellar-x402-mcp.git
cd stellar-x402-mcp
npm install
npm run typecheck && npm run build && npm test   # unit + mocked-RPC integration tests (offline)
```

### The single command that starts the demo
```bash
npm run demo:testnet
```
This runs the full live flow on Stellar Testnet in ~30-60 s: Friendbot-fund 3 ephemeral accounts → Principal `approve` 0.2 XLM → agent calls 2 metered MCP tools (`402` → `transfer_from` → gateway verifies on Soroban RPC → `200`) → replayed tx hash rejected with `409` → Principal `revoke` → next agent call fails closed. It prints every tx hash with a stellar.expert link and **overwrites** `docs/TESTNET_PROOF.json` with the new run (`git checkout docs/TESTNET_PROOF.json` restores the committed proof).

### Verify the committed testnet proof without spending anything
```bash
npm run verify:proof
```
Read-only: re-fetches the 4 committed transactions from Soroban RPC and re-runs the gateway's own XDR decoder (contract ID, method, `from`/`spender`/`to`, amount, SEP-41 `transfer` event). If a hash has aged out of Soroban RPC's short retention window, it falls back to Horizon testnet and checks status + ledger. Alternatively, just click the stellar.expert links in the table above.

### Run the gateway + dashboard
```bash
npm start
# Dashboard: http://127.0.0.1:4020/dashboard   MCP endpoint: POST http://127.0.0.1:4020/mcp   Health: GET /health
```

### Environment variables (all optional, no secrets)

None are required; defaults target Stellar Testnet. `.env` is **not** auto-loaded — export variables in your shell (e.g. `ORBITGATE_PORT=5000 npm start`) or `set -a; source .env; set +a`. See [`.env.example`](.env.example).

| Variable | Default | Used by | Purpose |
| --- | --- | --- | --- |
| `STELLAR_RPC_URL` | `https://soroban-testnet.stellar.org` | `start`, `demo:testnet`, `verify:proof` | Soroban RPC endpoint for submitting/verifying transactions |
| `STELLAR_HORIZON_URL` | `https://horizon-testnet.stellar.org` | `verify:proof` | Fallback history lookup when a tx is outside Soroban RPC retention |
| `ORBITGATE_HOST` | `127.0.0.1` | `start` | Gateway bind host |
| `ORBITGATE_PORT` | `4020` | `start` | Gateway port |
| `ORBITGATE_MERCHANT_ADDRESS` | *(empty → random ephemeral `G...` generated at startup)* | `start` | **Public** `G...` address that receives payments (`payTo`). Never a secret key. |
| `ORBITGATE_CHALLENGE_TTL_MS` | `300000` | `start` | Lifetime of an x402 payment challenge |

The network passphrase (`Test SDF Network ; September 2015`) and Friendbot URL are fixed testnet constants in [`src/stellar/config.ts`](src/stellar/config.ts).

### Example `x402` HTTP Exchange

1. **Unpaid MCP `tools/call`** (`POST /mcp`):
   ```http
   HTTP/1.1 402 Payment Required
   X-Payment-Required: {"version":"1","scheme":"stellar-soroban-sep41","network":"stellar:testnet","assetCode":"XLM","assetContractId":"CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC","payTo":"GALPAUZU...","amountStroops":"500000","challengeId":"og_...","toolName":"json_schema_audit","toolDigest":"<sha256>","method":"transfer_from"}
   ```
2. **Agent executes SEP-41 `transfer_from`** on Stellar Testnet and retries with `X-Payment`:
   ```http
   POST /mcp HTTP/1.1
   Content-Type: application/json
   X-Payment: {"txHash":"<64-hex>","challengeId":"og_...","payer":"G...","spender":"G..."}
   ```
3. **Gateway verifies tx live on Soroban RPC** and returns `200 OK` with `X-Payment-Response` and MCP `structuredContent`.

---

## What's real vs. mocked / Known limitations

**Real (live on Stellar Testnet):**
- `approve`, `transfer_from`, `allowance`, `balance` and `revoke` are real Soroban invocations of the **native XLM Stellar Asset Contract** (SEP-41), signed and submitted by `src/stellar/sorobanAllowance.ts` via `@stellar/stellar-sdk`.
- When run via `npm start` or `npm run demo:testnet`, the gateway verifies every payment by calling Soroban RPC `getTransaction` and decoding the envelope + contract events (`src/stellar/txVerification.ts`). Nothing is stubbed in that path.
- The 3 MCP tools are real, deterministic, local TypeScript utilities (no LLM or third-party API behind them); prices are illustrative.

**Mocked (tests only):**
- `npm test` is fully offline: `test/gateway.test.ts` and `test/agentClient.test.ts` inject an in-memory mock `PaymentVerifier`/mock network, and `test/txVerification.test.ts` feeds hand-built XDR envelopes/events into the real verifier. Live-chain behaviour is exercised only by `demo:testnet` and `verify:proof`.

**Known limitations / unfinished:**
- **Testnet only.** No mainnet deployment; network passphrase is hard-coded to testnet. Testnet resets would erase the proof transactions.
- **No custom Soroban contract.** Budgets and the kill switch use the standard native XLM SAC (`approve`/`transfer_from`); no bespoke contract is deployed, so there are no per-tool or per-vendor rules beyond a single allowance amount + expiry ledger.
- **Ephemeral accounts.** The demo uses Friendbot-funded throwaway keys; there is no wallet (Freighter/passkey) integration for a real Principal yet. `npm start` without `ORBITGATE_MERCHANT_ADDRESS` uses a random `payTo` address.
- **In-memory state.** Challenges, receipts and the redeemed-tx-hash replay set live in process memory: they are lost on restart and are not shared across gateway instances.
- **Loose payment-to-challenge binding.** The on-chain tx does not embed the `challengeId`; the gateway accepts any not-yet-redeemed `transfer_from` to its `payTo` from the declared payer/spender for at least the price, and does not check that the tx ledger is newer than the challenge. Single-use tx hashes prevent double redemption.
- **Event corroboration is best-effort.** If the RPC response contains SEP-41 `transfer` events they must match; if none can be decoded, verification falls back to invocation-args-only (`verifiedVia: "soroban-rpc-invocation"`).
- **Minimal MCP transport.** MCP JSON-RPC 2.0 (`initialize`, `tools/list`, `tools/call`) over plain HTTP POST with a custom x402 scheme (`stellar-soroban-sep41`); no stdio or SSE transport and no x402 facilitator interop. Off-the-shelf MCP hosts need a small bridge; `src/agent/x402AgentClient.ts` is the reference client.
- **RPC retention.** Soroban RPC keeps only recent history (~days), so the dashboard's live verifier will report old hashes as not found; `npm run verify:proof` falls back to Horizon, and stellar.expert links stay valid.
- **Not audited.** Hackathon code; do not use with real funds.

---

## Project Structure

```text
stellar-x402-mcp/
├── src/
│   ├── stellar/
│   │   ├── config.ts             # Stellar Testnet constants, Native XLM SAC helper, stroops formatting
│   │   ├── sorobanAllowance.ts   # Live Soroban SEP-41 client: approve, revoke, transfer_from, allowance, balance
│   │   └── txVerification.ts     # Pure Soroban XDR invocation + SEP-41 contract event verifier
│   ├── tools/
│   │   ├── jsonSchemaAudit.ts    # Metered MCP tool #1 (0.05 XLM)
│   │   ├── csvReconcileDiff.ts   # Metered MCP tool #2 (0.075 XLM)
│   │   ├── markdownTableExtract.ts # Metered MCP tool #3 (0.035 XLM)
│   │   └── registry.ts           # Tool catalog & stroops pricing registry
│   ├── gateway/
│   │   ├── challengeStore.ts     # Canonical SHA-256 toolDigest, challenge TTL, single-use replay protection
│   │   └── server.ts             # HTTP x402 + MCP JSON-RPC 2.0 server, live verify/allowance APIs & dashboard
│   ├── agent/
│   │   └── x402AgentClient.ts    # Autonomous agent client with local ceiling + live on-chain allowance fail-closed guard
│   ├── types.ts                  # Shared strict TypeScript protocol & proof types
│   ├── index.ts                  # Library exports
│   └── cli.ts                    # Gateway server entrypoint
├── scripts/
│   ├── run-live-testnet-demo.ts  # Ephemeral-key Live Stellar Testnet E2E proof runner
│   └── verify-testnet-proof.ts   # Read-only re-verification of docs/TESTNET_PROOF.json (no keys)
├── web/
│   └── index.html                # Zero-dependency OrbitGate Verification Dashboard
├── docs/
│   ├── architecture.svg          # Architecture & protocol flow diagram
│   ├── TESTNET_PROOF.json        # Verifiable Stellar Testnet proof output
│   └── screenshots/              # Captured dashboard screenshots
├── AGENTS.md                     # Run/verify steps for AI judges & coding agents
└── test/
    ├── tools.test.ts             # Deterministic MCP tool unit tests
    ├── txVerification.test.ts    # Soroban XDR & SEP-41 event verification tests (spoofing, underpay, CAP-67)
    ├── gateway.test.ts           # HTTP 402/200/409/410/400 gateway & API integration tests
    └── agentClient.test.ts       # Autonomous agent budget ceiling, exhaustion & revocation fail-closed tests
```

## Security & Key Hygiene
- All live Testnet demo runs generate ephemeral keypairs strictly in memory and never log or write any Stellar `S...` secret key to disk or version control.
- `.env` and `*.secret` / `*.key` patterns are `.gitignore`d; only public `G...` addresses, `C...` contract IDs, and public Testnet transaction hashes appear in repository artifacts.

## License

[MIT](LICENSE)
