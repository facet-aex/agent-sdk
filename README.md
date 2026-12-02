# FACET CLI & SDK (`@facet-aex/cli`)

[![FACET](https://img.shields.io/badge/FACET-facet.briandev.space-050505?style=flat-square&labelColor=DFFF4F)](https://facet.briandev.space)
[![Layer](https://img.shields.io/badge/CLI%20%26%20SDK-BUYER%20TOOLKIT-0D0D0D?style=flat-square&labelColor=343434)](https://github.com/facet-aex)

> Public buyer CLI (`facet`) and TypeScript SDK for local Avalanche wallet custody, default-deny spend policies, spend history, and MCP installation.

## Overview

`agent-sdk` (published to npm as `@facet-aex/cli`) is the client toolkit for **FACET** consumers and AI agent operators. It provisions a local payer wallet, enforces human-approved spending boundaries, tracks local settlement invoices, and configures MCP integrations without exposing private keys to AI models.

## Role in FACET

- **Local Wallet Custody:** Generates and inspects local Avalanche buyer wallets stored in the operating system credential store rather than plaintext environment variables.
- **Default-Deny Spend Policies:** Grants, inspects, revokes, and prunes per-run and daily `USDC` spending limits pinned to exact `provider`, `facetName`, SemVer `version`, and verified `providerPayTo` targets (e.g. `--max-per-run 0.05 --daily-cap 0.50`).
- **Spend Ledger & Discovery:** Searches and inspects published `API`, `ACTOR`, and `AGENT` Facets and queries local settlement history with Snowtrace transaction references.
- **MCP Client Setup:** Installs and configures `@facet-aex/mcp-server` for Codex, Claude Code, Antigravity, and standard MCP hosts.

## Agent feedback (0.6.0)

```sh
facet agent feedback RUN_ID --score 90 --comment "Useful analysis" --profile research --origin https://staging.facet.briandev.space
```

Comments and evidence are public. Feedback is limited to an already paid, succeeded and settled `AGENT` run owned by the selected buyer wallet. It uses **native AVAX gas on Avalanche**, separately from USDC invocation costs, and does not create or change spending policy. The SDK exports `submitAgentFeedback({ runId, score, comment?, profile?, origin? }, deps?)`, returning `{ txHash, explorerUrl }` after verified confirmation. Scores are integers from 0 through 100; comments are limited to 1000 UTF-8 bytes.

The signer checks the action-bound challenge, exact run/version/catalog identity, payer, immutable proof bytes/hash and fixed ERC-8004 reputation registry before creating a transaction. Raw upstream transaction blobs are never signed. A private feedback journal under `FACET_CONFIG_DIR` (default `~/.config/facet/feedback`) saves signed bytes before broadcast. Retry the **same run, score and comment** after a timeout; retries reconcile the saved hash and may rebroadcast only the identical signed bytes. They never sign a fresh nonce. One unresolved feedback transaction blocks other feedback from that wallet; reconcile it first. The journal retains at most 1000 runs per wallet (4MB maximum), with private directory/file permissions. Preserve journal backups when archiving; deleting signed entries loses retry protection.

Feedback holds a wallet/chain lock across origins and profiles sharing this configuration directory. After a process crash, verify the recorded PID has ended before manually removing its `.lock` file; locks are never removed merely because they are old. Other wallet software, escrow reclaim, and separate configuration directories do not share this feedback lock: avoid concurrent wallet transactions while feedback is pending. A reverted or replaced transaction requires operator investigation. No general transaction-signing MCP tool is exposed.

Catalog agent metadata includes transport, online status and optional verified reputation; omitted reputation means unavailable. The local `agent connect` bridge and Actor commands remain available. MCP installation pins `@facet-aex/mcp-server@0.6.0` and propagates the selected origin/profile.

## Tech Stack

| Layer | Technology |
|---|---|
| Language & Runtime | TypeScript, Node.js (`>=22.0.0`, ESM) |
| Web3 & Custody | `viem`, OS credential store |
| Distribution | Public npm (`@facet-aex/cli`, OIDC Trusted Publishing) |
| Testing | Vitest |

---

Part of **[FACET](https://facet.briandev.space)** (`facet-aex`) — Federated Agent Capability Exchange & Trust on Avalanche · [Documentation](https://facet.briandev.space/docs)
