import type { ActorScaffoldResult } from "./actor-scaffold.js";
import {
  CIRCLE_FAUCET_URL,
  formatUsdcDecimal,
  type EscrowReclaimResult,
  type EscrowStateSnapshot,
  type FujiWalletStatus,
} from "./fuji-wallet.js";
import type { InstallMcpResult } from "./mcp-install.js";
import { parseNonNegativeAtomic, snowtraceTxUrl } from "./spend-ledger.js";
import {
  getGrantPricingOptions,
  getPolicyGrantWarnings,
  type PricingModel,
  type PublicFacetRecord,
  type SpendPolicyGrant,
} from "./spend-policy.js";
import type { WalletCreateResult, WalletImportResult } from "./wallet-store.js";

function formatAtomicWithSymbol(atomic: string): string {
  try {
    const parsed = parseNonNegativeAtomic(atomic);
    return `${formatUsdcDecimal(parsed)} USDC`;
  } catch {
    return `${atomic} USDC`;
  }
}

type CatalogPricingDisplay = NonNullable<PublicFacetRecord["pricing"]>;

function formatPricingOptionSummary(
  opt: {
    model: PricingModel;
    priceAtomic: string;
    maxItemsCap?: number;
    maxAmountAtomic?: string;
    isPrimary?: boolean;
  },
  includePrimaryTag = false,
): string {
  const primaryTag = includePrimaryTag && opt.isPrimary ? " [primary]" : "";
  if (opt.model === "PAY_PER_RESULT") {
    const capPart =
      opt.maxItemsCap !== undefined ? `, cap ${opt.maxItemsCap}` : "";
    const maxPart = opt.maxAmountAtomic
      ? `, max ${formatAtomicWithSymbol(opt.maxAmountAtomic)}`
      : "";
    return `${formatAtomicWithSymbol(opt.priceAtomic)}/item (PAY_PER_RESULT${capPart}${maxPart})${primaryTag}`;
  }
  return `${formatAtomicWithSymbol(opt.priceAtomic)} (PAY_PER_RUN)${primaryTag}`;
}

export function formatWalletCreateText(
  profile: string,
  result: WalletCreateResult,
): string {
  return [
    `FACET Wallet Created (profile: ${profile})`,
    `  Address : ${result.address}`,
    `  Network : Avalanche (${result.chainId} / ${result.network})`,
    `  Storage : Protected OS credential store (private key never displayed)`,
    `  Next    : Fund with test USDC at ${CIRCLE_FAUCET_URL}, then run \`facet wallet status\``,
  ].join("\n");
}

export function formatWalletImportText(
  profile: string,
  result: WalletImportResult,
): string {
  return [
    `FACET Wallet Imported (profile: ${profile})`,
    `  Address : ${result.address}`,
    `  Network : Avalanche (${result.chainId} / ${result.network})`,
    `  Storage : Protected OS credential store`,
  ].join("\n");
}

export function formatWalletStatusText(
  profile: string,
  status: FujiWalletStatus,
): string {
  return [
    `FACET Wallet Status (profile: ${profile})`,
    `  Address : ${status.address}`,
    `  Network : Avalanche (${status.chainId} / ${status.network})`,
    `  Balance : ${status.balanceFormatted} ${status.symbol}`,
    `  Asset   : ${status.assetAddress}`,
    `  Note    : ${status.fundingNote}`,
  ].join("\n");
}

export function formatFacetSearchText(facets: PublicFacetRecord[]): string {
  if (facets.length === 0) {
    return "No Facets found.";
  }

  const lines: string[] = [`FACET Catalog (${facets.length} facet(s))`];
  facets.forEach((facet, index) => {
    lines.push(
      `\n${index + 1}. ${facet.provider}/${facet.facetName}@${facet.version}  [${facet.facetType}]`,
    );
    lines.push(`   Title   : ${facet.facetDisplayName}`);
    const summaryText = facet.summary ?? facet.description;
    if (summaryText) {
      lines.push(`   Summary : ${summaryText}`);
    }
    const pricingOptions: CatalogPricingDisplay[] =
      facet.pricingOptions && facet.pricingOptions.length > 0
        ? facet.pricingOptions
        : facet.pricing
          ? [facet.pricing]
          : [];
    if (pricingOptions.length > 0) {
      const formattedOptions = pricingOptions.map((opt) =>
        formatPricingOptionSummary(opt, pricingOptions.length > 1),
      );
      lines.push(`   Pricing : ${formattedOptions.join(" | ")}`);
      lines.push(`   Pay To  : ${pricingOptions[0]!.payTo}`);
    } else {
      lines.push("   Pricing : free / unpriced");
    }
    if (facet.facetType === "ACTOR") {
      lines.push(
        `   Registry: ${facet.actorMeta?.registryVerified ? "verified on Avalanche" : "unverified"}`,
      );
    } else if (facet.facetType === "AGENT") {
      lines.push(
        `   Registry: ${facet.agentMeta?.registryVerified ? "verified on Avalanche" : "unverified"}${facet.agentMeta?.erc8004TokenId ? ` (ERC-8004 #${facet.agentMeta.erc8004TokenId})` : ""}`,
      );
    } else if (facet.facetType === "API") {
      lines.push(
        `   Registry: ${facet.apiMeta?.registryVerified ? "verified on Avalanche" : "unverified"}${facet.apiMeta ? ` (${facet.apiMeta.method} ${facet.apiMeta.pathTemplate})` : ""}`,
      );
    }
  });
  return lines.join("\n");
}

function formatSchemaSummaryLines(schema: Record<string, unknown>): string[] {
  const properties = schema.properties;
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) {
    return [`  Input Schema : ${JSON.stringify(schema)}`];
  }

  const required = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((item): item is string => typeof item === "string")
      : [],
  );
  const entries = Object.entries(properties as Record<string, unknown>);
  if (entries.length === 0) {
    return ["  Input Schema : {} (no properties)"];
  }

  const lines = ["  Input Schema :"];
  for (const [key, rawDef] of entries) {
    const def =
      rawDef && typeof rawDef === "object"
        ? (rawDef as Record<string, unknown>)
        : {};
    const typeLabel =
      typeof def.type === "string" ? def.type : "any";
    const reqLabel = required.has(key) ? "required" : "optional";
    const defaultLabel =
      def.default !== undefined ? `, default=${JSON.stringify(def.default)}` : "";
    const descLabel =
      typeof def.description === "string" && def.description.trim()
        ? ` — ${def.description.trim()}`
        : "";
    lines.push(
      `    - ${key} (${typeLabel}, ${reqLabel}${defaultLabel})${descLabel}`,
    );
  }
  return lines;
}

export function formatFacetInspectText(facet: PublicFacetRecord): string {
  const lines: string[] = [
    `FACET Detail: ${facet.provider}/${facet.facetName}@${facet.version}`,
    `  Title      : ${facet.facetDisplayName}`,
    `  Type       : ${facet.facetType}`,
    `  Provider   : ${facet.provider}`,
    `  Facet Name : ${facet.facetName}`,
    `  Version    : ${facet.version}`,
  ];

  if (facet.category) {
    lines.push(`  Category   : ${facet.category}`);
  }
  if (facet.tags && facet.tags.length > 0) {
    lines.push(`  Tags       : ${facet.tags.join(", ")}`);
  }
  if (facet.description) {
    lines.push(`  Description: ${facet.description}`);
  }

  const pricingOptions: CatalogPricingDisplay[] =
    facet.pricingOptions && facet.pricingOptions.length > 0
      ? facet.pricingOptions
      : facet.pricing
        ? [facet.pricing]
        : [];
  if (pricingOptions.length > 0) {
    const first = pricingOptions[0]!;
    for (const opt of pricingOptions) {
      const primaryTag =
        pricingOptions.length > 1 && opt.isPrimary ? " [primary]" : "";
      if (opt.model === "PAY_PER_RESULT") {
        const capPart =
          opt.maxItemsCap !== undefined ? `, cap ${opt.maxItemsCap}` : "";
        const maxPart = opt.maxAmountAtomic
          ? `, max ${formatAtomicWithSymbol(opt.maxAmountAtomic)}`
          : "";
        lines.push(
          `  Pricing    : ${formatAtomicWithSymbol(opt.priceAtomic)}/item | PAY_PER_RESULT${capPart}${maxPart}${primaryTag}`,
        );
      } else {
        lines.push(
          `  Pricing    : ${formatAtomicWithSymbol(opt.priceAtomic)} | PAY_PER_RUN${primaryTag}`,
        );
      }
    }
    lines.push(`  Pay To     : ${first.payTo}`);
    lines.push(
      `  Asset      : ${first.assetAddress} (chainId ${first.chainId})`,
    );
  }

  if (facet.apiMeta) {
    lines.push(
      `  Endpoint   : ${facet.apiMeta.method} ${facet.apiMeta.pathTemplate}`,
    );
    if (facet.apiMeta.datasetPath) {
      lines.push(`  Dataset    : ${facet.apiMeta.datasetPath}`);
    }
    lines.push(
      `  Registry   : ${facet.apiMeta.registryVerified ? "verified" : "unverified"}${facet.apiMeta.registryTxHash ? ` (${snowtraceTxUrl(facet.apiMeta.registryTxHash)})` : ""}`,
    );
  }

  if (facet.actorMeta) {
    lines.push(`  Runtime    : ${facet.actorMeta.runtime}`);
    lines.push(`  Image      : ${facet.actorMeta.imageDigest}`);
    lines.push(
      `  Registry   : ${facet.actorMeta.registryVerified ? "verified" : "unverified"}${facet.actorMeta.registryTxHash ? ` (${snowtraceTxUrl(facet.actorMeta.registryTxHash)})` : ""}`,
    );
  }

  if (facet.agentMeta) {
    lines.push(
      `  ERC-8004   : token #${facet.agentMeta.erc8004TokenId} @ ${facet.agentMeta.erc8004Registry} (chain ${facet.agentMeta.erc8004ChainId})`,
    );
    if (facet.agentMeta.onlineStatus) lines.push(`  Agent Status: ${facet.agentMeta.onlineStatus}`);
    if (facet.agentMeta.reputation) lines.push(`  Reputation : ${facet.agentMeta.reputation.averageScore ?? "unavailable"}/100 (${facet.agentMeta.reputation.verifiedFeedbackCount} verified feedback)`);
    lines.push(`  Task Kind  : ${facet.agentMeta.taskKind}`);
    lines.push(
      `  Registry   : ${facet.agentMeta.registryVerified ? "verified" : "unverified"}${facet.agentMeta.registryTxHash ? ` (${snowtraceTxUrl(facet.agentMeta.registryTxHash)})` : ""}`,
    );
  }

  if (facet.inputSchema) {
    lines.push(...formatSchemaSummaryLines(facet.inputSchema));
  }

  return lines.join("\n");
}

export function formatPolicyGrantText(
  profile: string,
  policy: SpendPolicyGrant,
): string {
  const options = getGrantPricingOptions(policy);
  const pricingSummary = options
    .map((opt) => formatPricingOptionSummary(opt))
    .join(" | ");
  const warnings = getPolicyGrantWarnings(policy);
  const lines = [
    `FACET Policy Granted (profile: ${profile})`,
    `  Target     : ${policy.provider}/${policy.facetName}@${policy.version}  [${policy.facetType}] (${policy.facetDisplayName})`,
    `  Pricing    : ${pricingSummary}`,
    `  Max / Run  : ${formatAtomicWithSymbol(policy.maxPerRunAtomic)}`,
    `  Daily Cap  : ${formatAtomicWithSymbol(policy.dailyCapAtomic)} (${policy.dayBoundary})`,
    `  Pay To     : ${policy.providerPayTo}`,
    `  Settlement : ${policy.settlementContract} (chainId ${policy.chainId})`,
    `  Expires At : ${policy.expiresAt}`,
    `  Registry Tx: ${snowtraceTxUrl(policy.registryTxHash)}`,
  ];
  for (const warning of warnings) {
    lines.push(`  ${warning}`);
  }
  return lines.join("\n");
}

function policyBadge(policy: SpendPolicyGrant, now: Date): string {
  if (policy.revokedAt) return "REVOKED";
  if (now.getTime() >= Date.parse(policy.expiresAt)) return "EXPIRED";
  return "ACTIVE";
}

export function formatPolicyShowText(
  result: { profile: string; dayBoundary: "UTC"; policies: SpendPolicyGrant[] },
  now: Date = new Date(),
): string {
  if (result.policies.length === 0) {
    return [
      `FACET Spending Policies (profile: ${result.profile}, dayBoundary: ${result.dayBoundary})`,
      "No policies granted yet. Run `facet policy grant --provider <provider> --facet <facet-name>` to authorize a Facet.",
    ].join("\n");
  }

  const lines = [
    `FACET Spending Policies (profile: ${result.profile}, ${result.policies.length} policy/policies, dayBoundary: ${result.dayBoundary})`,
  ];
  for (const policy of result.policies) {
    const badge = policyBadge(policy, now);
    const options = getGrantPricingOptions(policy);
    const pricingSummary = options
    .map((opt) => formatPricingOptionSummary(opt))
    .join(" | ");
    lines.push(
      `- [${badge}] ${policy.provider}/${policy.facetName}@${policy.version}  [${policy.facetType}] (${policy.facetDisplayName})`,
    );
    lines.push(
      `  Price: ${pricingSummary} | Max/Run: ${formatAtomicWithSymbol(policy.maxPerRunAtomic)} | Daily Cap: ${formatAtomicWithSymbol(policy.dailyCapAtomic)}`,
    );
    lines.push(`  Pay To: ${policy.providerPayTo}`);
    lines.push(
      policy.revokedAt
        ? `  Revoked At: ${policy.revokedAt} | Expires: ${policy.expiresAt}`
        : `  Expires: ${policy.expiresAt}`,
    );
    for (const warning of getPolicyGrantWarnings(policy)) {
      lines.push(`  ${warning}`);
    }
  }
  return lines.join("\n");
}

export function formatPolicyRevokeText(
  profile: string,
  result: { revoked: boolean; count: number },
): string {
  return `Revoked ${result.count} policy/policies in profile '${profile}'.`;
}

export function formatPolicyPruneText(
  profile: string,
  result: { pruned: number },
): string {
  return `Pruned ${result.pruned} policy/policies from profile '${profile}'.`;
}

export function formatMcpInstallText(result: InstallMcpResult): string {
  const lines = [
    `FACET MCP Installed (${result.client})`,
    `  Method  : ${result.method}`,
    ...(result.configPath ? [`  Config  : ${result.configPath}`] : []),
    ...(result.backupPath ? [`  Backup  : ${result.backupPath}`] : []),
    `  Command : ${result.spec.command} ${result.spec.args.join(" ")}`,
    `  Origin  : ${result.spec.env.FACET_CONTROL_API_URL}`,
  ];
  if (result.spec.env.FACET_PROFILE) {
    lines.push(`  Profile : ${result.spec.env.FACET_PROFILE}`);
  }
  return lines.join("\n");
}

export function formatPublishActorText(facet: unknown): string {
  if (!facet || typeof facet !== "object" || Array.isArray(facet)) {
    return `Actor submission response: ${String(facet)}`;
  }
  const rec = facet as Record<string, unknown>;
  const provider = typeof rec.provider === "string" ? rec.provider : "?";
  const facetName = typeof rec.facetName === "string" ? rec.facetName : "?";
  const version = typeof rec.version === "string" ? rec.version : "?";
  const lines = [`FACET Actor Submitted: ${provider}/${facetName}@${version}`];
  if (typeof rec.facetDisplayName === "string") {
    lines.push(`  Title  : ${rec.facetDisplayName}`);
  }
  if (typeof rec.facetType === "string") {
    lines.push(`  Type   : ${rec.facetType}`);
  }
  if (typeof rec.status === "string") {
    lines.push(`  Status : ${rec.status}`);
  }
  if (typeof rec.visibility === "string") {
    lines.push(`  Access : ${rec.visibility}`);
  }
  if (typeof rec.imageDigest === "string") {
    lines.push(`  Image  : ${rec.imageDigest}`);
  }
  return lines.join("\n");
}

export function formatEscrowStatusText(snapshot: EscrowStateSnapshot): string {
  const lines = [
    `FACET Avalanche Escrow (${snapshot.state})`,
    `  Run ID   : ${snapshot.runId}`,
    `  Contract : ${snapshot.contractAddress}`,
    `  Payer    : ${snapshot.payer}`,
    `  Provider : ${snapshot.creatorPayTo}`,
    `  Locked   : ${formatUsdcDecimal(BigInt(snapshot.maxAmountAtomic))} USDC`,
  ];
  if (snapshot.expiresAtIso) {
    lines.push(
      `  Expires  : ${snapshot.expiresAtIso} (${snapshot.expired ? "EXPIRED - ready to reclaim" : "active"})`,
    );
  }
  return lines.join("\n");
}

export function formatEscrowReclaimText(
  result: EscrowReclaimResult & { ledgerReleased: number },
): string {
  return [
    "Reclaimed Expired Avalanche Escrow",
    `  Run ID   : ${result.runId}`,
    `  Contract : ${result.contractAddress}`,
    `  Returned : ${formatUsdcDecimal(BigInt(result.refundAmountAtomic))} USDC -> ${result.payer}`,
    `  Tx Hash  : ${result.txHash}`,
    `  Explorer : https://testnet.snowtrace.io/tx/${result.txHash}`,
    `  Ledger   : ${result.ledgerReleased} pending reservation(s) released`,
  ].join("\n");
}

export function formatActorInitText(result: ActorScaffoldResult): string {
  return [
    `FACET Actor Initialized (${result.manifest.name}@${result.manifest.version})`,
    `  Directory : ${result.dir}`,
    `  Title     : ${result.manifest.title}`,
    `  Egress    : ${result.manifest.network?.egress ?? "PUBLIC_HTTP"}`,
    `  Files     : ${result.files.join(", ")}`,
    "  Next      : Push to GitHub and build in FACET Actor Studio.",
  ].join("\n");
}

export function formatCliHelpText(): string {
  return [
    "FACET CLI (@facet-aex/cli)",
    "",
    "Usage:",
    "  facet <command> [options] [--json]",
    "",
    "Commands:",
    "  agent feedback RUN_ID --score 0..100 [--comment PUBLIC_TEXT] [--profile NAME] [--origin HTTPS_ORIGIN] (native AVAX gas)",
    "  agent connect --agent <provider/name@1.0.0> --adapter codex|claude|cmd [--token-stdin | --token <token>] [--auth-home <path>] [--cmd <fixed-command>] [--workdir <empty-directory>] [--origin <https-origin>]",
    "    Token: prefer --token-stdin or FACET_BRIDGE_TOKEN; explicit --token is visible in process arguments.",
    "    Codex/Claude require --auth-home: an isolated provider-provisioned credential directory, never your personal config directory.",
    "    Omitted workdir: temporary empty directory, removed on exit. Supplied workdir must be empty; it is preserved.",
    "    Workdir ancestors cannot contain project config, instructions, MCP, or .env; auth source permits only auth.json (Codex) or .credentials.json (Claude).",
    "    Credential source is locked; only its credential is copied to an ephemeral operational home. Valid refresh is saved atomically; runtime config/cache is removed.",
    "    Known credential values and common encoded forms are blocked from outputs; this is a bounded guard, not complete data-loss prevention.",
    "    Child environment passes PATH and isolated HOME/config paths only. No inherited provider project configuration or bridge/payment keys.",
    "    Codex uses a read-only sandbox. Read-only does not hide other readable private files or isolate filesystem/network access; use a dedicated OS account/container for confidentiality.",
    "    Claude disables built-in/MCP tools. Custom commands are provider-trusted programs without an additional sandbox; buyers cannot select the executable.",
    '    Custom stdin: pure JSON {"input": <buyer input>} plus one newline; Codex/Claude also receive instruction text.',
    "    Adapter protocol: final JSON {result, dataset?, citations?, logs?}; explicit dataset [] stays empty, otherwise one row derives from the whole nonempty result.",
    "  wallet create [--profile <name>]",
    "  wallet import [--profile <name>]",
    "  wallet status [--profile <name>]",
    "  search [query] [--type API|ACTOR|AGENT] [--category <slug>] [--origin <url>]",
    "  inspect (<provider/facet-name> | --provider <provider> --facet <facet-name>) [--version <semver>]",
    "  policy grant (--facet <provider/facet-name> | --provider <provider> --facet <facet-name>) [--version <semver>] [--pricing-model PAY_PER_RUN|PAY_PER_RESULT] [--max-per-run <usdc>] [--daily-cap <usdc>] [--expires <ISO8601>] [--profile <name>]",
    "  policy show [--provider <provider>] [--facet <provider/facet-name|facet-name>] [--version <semver>] [--profile <name>]",
    "  policy revoke (([--provider <provider>] --facet <provider/facet-name|facet-name>) [--version <semver>] | --all) [--profile <name>]",
    "  policy prune [--provider <provider>] [--facet <provider/facet-name|facet-name>] [--version <semver>] [--all] [--profile <name>]",
    "  spend history [--profile <name>] [--status PENDING|SETTLED|RELEASED|FAILED] [--day YYYY-MM-DD] [--provider <provider>] [--facet <facet-name>] [--version <semver>]",
    "  escrow status <run-id> [--contract <addr>] [--rpc-url <url>]",
    "  escrow reclaim <run-id> [--profile <name>] [--contract <addr>] [--rpc-url <url>]",
    "  mcp config <codex|claude|antigravity> [--profile <name>] [--origin <url>] [--mcp-version <semver>]",
    "  mcp install <codex|claude|antigravity> [--profile <name>] [--origin <url>] [--mcp-version <semver>]",
    "  actor init [dir] [--name <kebab>] [--title <title>]",
    "  publish-actor --file <actor-manifest.json> [--origin <url>]",
    "",
    "Global Options:",
    "  --json       Emit structured JSON instead of human-readable text",
    "  -h, --help   Show this help message",
  ].join("\n");
}
