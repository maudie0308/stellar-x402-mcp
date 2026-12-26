# OrbitGate (`stellar-x402-mcp`)

**Soroban SEP-41 Delegated Agent Allowances + HTTP `x402` Metered MCP Server on Stellar Testnet**

Built for **DoraHacks — Stellar Hacks: Full Orbit**.

OrbitGate solves the custody and metering problem for autonomous AI agents paying for [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) tools. Instead of giving an AI agent a funded treasury secret key or managing brittle prepaid API accounts, a human **Principal** uses Stellar's live **Native XLM Stellar Asset Contract (SEP-41)** to grant an AI **Agent** a strict, ledger-expiring on-chain spending allowance (`approve`) with an instant on-chain kill-switch (`revoke`). When the agent invokes a metered MCP tool, OrbitGate issues an **HTTP `402 Payment Required`** `x402` challenge bound to the exact tool call's SHA-256 digest; the agent pays via Soroban `transfer_from` (~5-second finality, sub-cent fees), and the gateway independently verifies both the Soroban invocation and emitted SEP-41 `transfer` contract event live against Soroban RPC before returning the tool output.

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

## Quickstart

Requires **Node.js >= 20**.

```bash
# 1. Install dependencies
npm install

# 2. Typecheck, build, and run the full unit + mock-RPC integration test suite
npm run typecheck && npm run build && npm test

# 3. Execute a fresh live end-to-end Stellar Testnet proof (Friendbot -> approve -> 2x paid MCP calls -> replay 409 -> revoke)
npm run demo:testnet

# 4. Launch the OrbitGate MCP Gateway & Interactive Verification Dashboard
npm start
# Open http://127.0.0.1:4020/dashboard
```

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
│   └── run-live-testnet-demo.ts  # Ephemeral-key Live Stellar Testnet E2E proof runner
├── web/
│   └── index.html                # Zero-dependency OrbitGate Verification Dashboard
├── docs/
│   ├── architecture.svg          # Architecture & protocol flow diagram
│   ├── TESTNET_PROOF.json        # Verifiable Stellar Testnet proof output
│   └── screenshots/              # Captured dashboard screenshots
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
