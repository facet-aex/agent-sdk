#!/usr/bin/env node
import {
  connectAgent,
  parseAgentConnectArgs,
  type ConnectAgentOptions,
  type BridgeDependencies,
} from "./agent-bridge.js";
import {
  submitAgentFeedback,
  type AgentFeedbackOptions,
  type AgentFeedbackDependencies,
  type AgentFeedbackResult,
} from "./reputation.js";
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_FACET_ORIGIN,
  FacetClient,
  PolicyStore,
  SpendLedger,
  SpendPolicyError,
  WalletStore,
  WalletStoreError,
  buildFacetMcpSpec,
  defaultPolicyStorePath,
  defaultSpendLedgerPath,
  formatActorInitText,
  formatCliHelpText,
  formatEscrowReclaimText,
  formatEscrowStatusText,
  formatFacetInspectText,
  formatFacetSearchText,
  formatMcpInstallText,
  formatPolicyGrantText,
  formatPolicyPruneText,
  formatPolicyRevokeText,
  formatPolicyShowText,
  formatPublishActorText,
  formatSpendHistory,
  formatSpendHistoryText,
  formatWalletCreateText,
  formatWalletImportText,
  formatWalletStatusText,
  getPolicyGrantWarnings,
  installMcpClient,
  isMcpClientName,
  isValidFacetName,
  isValidFacetType,
  isValidPricingModel,
  isValidSemver,
  isValidUsername,
  parseFacetRef,
  parseUsdcToAtomic,
  readEscrowState,
  readFujiWalletStatus,
  reclaimExpiredEscrow,
  redactSecrets,
  renderMcpConfigSnippet,
  resolveProfileName,
  scaffoldActorProject,
  type EscrowRpcClient,
  type FacetType,
  type FujiRpcClient,
  type PricingModel,
  type SpendEntryStatus,
} from "./index.js";

export interface CliDependencies {
  submitFeedback?: (options: AgentFeedbackOptions, deps?: AgentFeedbackDependencies) => Promise<AgentFeedbackResult>;
  connectAgent?: (
    options: ConnectAgentOptions,
    deps?: BridgeDependencies,
  ) => Promise<void>;
  readBridgeToken?: () => Promise<string>;
  walletStore?: WalletStore;
  policyStore?: PolicyStore;
  spendLedger?: SpendLedger;
  fujiClient?: FujiRpcClient;
  escrowClient?: EscrowRpcClient;
  promptSecret?: (prompt: string) => Promise<string>;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  env?: NodeJS.ProcessEnv;
}

const FORBIDDEN_KEY_FLAGS = [
  "--private-key",
  "--key",
  "--secret",
  "-k",
] as const;

function argValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index < 0) return undefined;
  const next = args[index + 1];
  return next !== undefined && !next.startsWith("--") ? next : undefined;
}

function assertNoSecretInArgv(args: string[]): void {
  for (const arg of args) {
    const lower = arg.toLowerCase();
    if (
      FORBIDDEN_KEY_FLAGS.some(
        (flag) => lower === flag || lower.startsWith(`${flag}=`),
      ) ||
      /^0x[0-9a-f]{64}$/iu.test(arg) ||
      /^[0-9a-f]{64}$/iu.test(arg)
    ) {
      throw new WalletStoreError(
        "PRIVATE_KEY_ARG_FORBIDDEN",
        "Private keys must never be passed on the command line. Use the interactive prompt in `facet wallet import`.",
      );
    }
  }
}

async function defaultPromptSecret(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) {
    const rl = createInterface({
      input: process.stdin,
      terminal: false,
    });
    try {
      for await (const line of rl) {
        return line.trim();
      }
      return "";
    } finally {
      rl.close();
    }
  }

  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    let buffer = "";
    process.stderr.write(prompt);
    stdin.setRawMode(true);
    stdin.resume();

    const cleanup = () => {
      stdin.removeListener("data", onData);
      stdin.setRawMode(Boolean(wasRaw));
      stdin.pause();
    };

    const onData = (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      for (const ch of text) {
        if (ch === "\u0003") {
          cleanup();
          process.stderr.write("\n");
          reject(new Error("Prompt cancelled."));
          return;
        }
        if (ch === "\r" || ch === "\n") {
          cleanup();
          process.stderr.write("\n");
          resolve(buffer.trim());
          return;
        }
        if (ch === "\u007f" || ch === "\b") {
          buffer = buffer.slice(0, -1);
          continue;
        }
        buffer += ch;
      }
    };

    stdin.on("data", onData);
  });
}

function formatCliError(error: unknown): string {
  if (error instanceof WalletStoreError) {
    return `${error.code}: ${redactSecrets(error.message)}`;
  }
  if (
    error &&
    typeof error === "object" &&
    "code" in error &&
    error instanceof Error
  ) {
    return `${String((error as { code: unknown }).code)}: ${redactSecrets(error.message)}`;
  }
  return redactSecrets(error instanceof Error ? error.message : String(error));
}

function parseOptionalPolicyFilter(subRest: string[]): {
  provider?: string;
  facetName?: string;
  version?: string;
} {
  const providerArg = argValue(subRest, "--provider");
  const facetArg = argValue(subRest, "--facet");
  const versionArg = argValue(subRest, "--version");

  if (versionArg !== undefined && !isValidSemver(versionArg)) {
    throw new Error(
      `Invalid version '${versionArg}'. Expected SemVer MAJOR.MINOR.PATCH.`,
    );
  }

  if (facetArg && facetArg.includes("/")) {
    const { provider, facetName } = parseFacetRef(facetArg, providerArg);
    return {
      provider,
      facetName,
      ...(versionArg ? { version: versionArg } : {}),
    };
  }

  if (providerArg !== undefined && !isValidUsername(providerArg)) {
    throw new Error(
      `Invalid provider '${providerArg}'. Must be 8-16 lowercase hyphenated kebab-case characters.`,
    );
  }
  if (facetArg !== undefined && !isValidFacetName(facetArg)) {
    throw new Error(
      `Invalid facetName '${facetArg}'. Must be 4-32 lowercase hyphenated kebab-case characters.`,
    );
  }

  return {
    ...(providerArg ? { provider: providerArg } : {}),
    ...(facetArg ? { facetName: facetArg } : {}),
    ...(versionArg ? { version: versionArg } : {}),
  };
}

export async function runCli(
  argv: string[],
  deps: CliDependencies = {},
): Promise<number> {
  const stdout = deps.stdout ?? ((line: string) => console.log(line));
  const stderr = deps.stderr ?? ((line: string) => console.error(line));
  const env = deps.env ?? process.env;
  const jsonOutput = argv.includes("--json");
  const cleanArgv = argv.filter((arg) => arg !== "--json" && arg !== "--text");
  const [command, ...rest] = cleanArgv;

  const emit = (data: unknown, formatText: () => string): void => {
    stdout(jsonOutput ? JSON.stringify(data, null, 2) : formatText());
  };

  let bridgeToken = command === "agent"
    ? argValue(rest, "--token") ?? env.FACET_BRIDGE_TOKEN ?? ""
    : "";
  try {
    if (command === "agent" && rest[0] === "feedback") {
      const args = rest.slice(1);
      assertNoSecretInArgv(args);
      const runId = args[0];
      const rawScore = argValue(args, "--score");
      if (!runId || rawScore === undefined || !/^(?:0|[1-9][0-9]*)$/u.test(rawScore)) {
        throw new Error("Usage: facet agent feedback RUN_ID --score 0..100 [--comment TEXT] [--profile NAME] [--origin HTTPS_ORIGIN]. Comments are public; feedback requires native AVAX gas.");
      }
      const seen = new Set<string>();
      for (let i = 1; i < args.length; i += 2) {
        const flag = args[i]!;
        if (!["--score", "--comment", "--profile", "--origin"].includes(flag) || args[i + 1] === undefined || seen.has(flag)) {
          throw new Error("Unknown, duplicate, or missing feedback option.");
        }
        seen.add(flag);
      }
      const comment = argValue(args, "--comment");
      const result = await (deps.submitFeedback ?? submitAgentFeedback)({
        runId,
        score: Number(rawScore),
        ...(comment !== undefined ? { comment } : {}),
        profile: resolveProfileName(argValue(args, "--profile"), env),
        origin: argValue(args, "--origin") ?? env.FACET_ORIGIN ?? DEFAULT_FACET_ORIGIN,
      }, {
        env,
        ...(deps.walletStore ? { walletStore: deps.walletStore } : {}),
      });
      emit(result, () => [
        "Verified Agent Feedback on Avalanche",
        `  Transaction: ${result.txHash}`,
        `  Explorer: ${result.explorerUrl}`,
        "  Gas: native AVAX (separate from USDC invocation policy). Comments are public.",
      ].join("\n"));
      return 0;
    }
    if (command === "agent") {
      if (rest[0] !== "connect") {
        throw new Error("Usage: facet agent connect --agent provider/name@1.0.0 --adapter codex|claude|cmd");
      }
      const options = parseAgentConnectArgs(rest.slice(1), env);
      if (options.tokenStdin) {
        options.token = await (deps.readBridgeToken ?? (() => defaultPromptSecret("Bridge token: ")))();
      }
      bridgeToken = options.token;
      await (deps.connectAgent ?? connectAgent)(options, { env });
      return 0;
    }
    if (!command) {
      stderr(formatCliHelpText());
      return 1;
    }

    if (command === "--help" || command === "-h" || command === "help") {
      stdout(formatCliHelpText());
      return 0;
    }

    if (command === "wallet") {
      const [subcommand, ...subRest] = rest;
      assertNoSecretInArgv(subRest);
      const profileArg = argValue(subRest, "--profile");
      const profile = resolveProfileName(profileArg, env);
      const walletStore = deps.walletStore ?? new WalletStore({ profile });

      if (subcommand === "create") {
        const result = await walletStore.createWallet();
        emit(result, () => formatWalletCreateText(profile, result));
        return 0;
      }

      if (subcommand === "import") {
        const promptSecret = deps.promptSecret ?? defaultPromptSecret;
        const rawKey = await promptSecret(
          "Enter Avalanche private key (0x..., input hidden): ",
        );
        const result = await walletStore.importWallet(rawKey);
        emit(result, () => formatWalletImportText(profile, result));
        return 0;
      }

      if (subcommand === "status") {
        const address = await walletStore.getWalletAddress();
        const status = await readFujiWalletStatus(address, {
          ...(deps.fujiClient ? { client: deps.fujiClient } : {}),
          ...(env.FACET_FUJI_RPC_URL ? { rpcUrl: env.FACET_FUJI_RPC_URL } : {}),
        });
        emit({ profile, ...status }, () =>
          formatWalletStatusText(profile, status),
        );
        return 0;
      }

      stderr("Usage: facet wallet <create|import|status> [--profile <name>] [--json]");
      return 1;
    }

    if (command === "spend") {
      const [subcommand, ...subRest] = rest;
      if (subcommand === "history") {
        const profile = resolveProfileName(
          argValue(subRest, "--profile"),
          env,
        );
        const spendLedger =
          deps.spendLedger ??
          new SpendLedger({
            filePath: defaultSpendLedgerPath(env, profile),
          });
        const statusArg = argValue(subRest, "--status") as
          | SpendEntryStatus
          | undefined;
        if (
          statusArg &&
          !["PENDING", "SETTLED", "RELEASED", "FAILED"].includes(statusArg)
        ) {
          throw new Error(
            `Invalid status '${statusArg}'. Expected PENDING, SETTLED, RELEASED, or FAILED.`,
          );
        }
        const dayArg = argValue(subRest, "--day");
        const filter = parseOptionalPolicyFilter(subRest);
        const entries = await spendLedger.list({
          ...(statusArg ? { status: statusArg } : {}),
          ...(dayArg ? { utcDay: dayArg } : {}),
          ...filter,
        });
        const report = formatSpendHistory(entries);
        emit({ profile, ...report }, () =>
          formatSpendHistoryText(profile, report),
        );
        return 0;
      }
      stderr(
        "Usage: facet spend history [--profile <name>] [--status SETTLED|PENDING|RELEASED|FAILED] [--day YYYY-MM-DD] [--provider <provider>] [--facet <facet-name>] [--version <semver>] [--json]",
      );
      return 1;
    }

    if (command === "actor") {
      const [subcommand, ...subRest] = rest;
      if (subcommand === "init") {
        let dirArg = ".";
        for (let i = 0; i < subRest.length; i += 1) {
          const token = subRest[i]!;
          if (token === "--name" || token === "--title") {
            i += 1;
            continue;
          }
          if (!token.startsWith("--")) {
            dirArg = token;
            break;
          }
        }
        const derivedName = basename(resolve(dirArg))
          .toLowerCase()
          .replace(/[^a-z0-9-]+/gu, "-")
          .replace(/^-+|-+$/gu, "");
        const nameArg = argValue(subRest, "--name") ?? derivedName;
        const titleArg = argValue(subRest, "--title");
        const result = await scaffoldActorProject(dirArg, {
          name: nameArg,
          ...(titleArg !== undefined ? { title: titleArg } : {}),
        });
        emit(result, () => formatActorInitText(result));
        return 0;
      }
      stderr(
        "Usage: facet actor init [dir] [--name <kebab>] [--title <title>] [--json]",
      );
      return 1;
    }

    const controlApiUrl =
      argValue(rest, "--origin") ??
      env.FACET_CONTROL_API_URL ??
      DEFAULT_FACET_ORIGIN;
    const client = new FacetClient({
      controlApiUrl,
      ...(env.FACET_GATEWAY_URL ? { gatewayUrl: env.FACET_GATEWAY_URL } : {}),
      ...(env.FACET_DEV_USER ? { devUser: env.FACET_DEV_USER } : {}),
      ...(env.FACET_BEARER_TOKEN ? { bearerToken: env.FACET_BEARER_TOKEN } : {}),
    });

    if (command === "policy") {
      const [subcommand, ...subRest] = rest;
      const profile = resolveProfileName(argValue(subRest, "--profile"), env);
      const policyStore =
        deps.policyStore ??
        new PolicyStore({
          profile,
          filePath: defaultPolicyStorePath(env, profile),
        });

      if (subcommand === "grant") {
        const providerArg = argValue(subRest, "--provider");
        const facetArg = argValue(subRest, "--facet");
        const version = argValue(subRest, "--version");
        const pricingModelArg = argValue(subRest, "--pricing-model");
        const maxPerRun = argValue(subRest, "--max-per-run");
        const dailyCap = argValue(subRest, "--daily-cap");
        const expires = argValue(subRest, "--expires");

        if (!facetArg) {
          stderr(
            "Usage: facet policy grant (--facet <provider/facet-name> | --provider <provider> --facet <facet-name>) [--version <semver>] [--pricing-model PAY_PER_RUN|PAY_PER_RESULT] [--max-per-run <usdc>] [--daily-cap <usdc>] [--expires <ISO8601>] [--profile <name>] [--json]",
          );
          return 1;
        }
        if (version !== undefined && !isValidSemver(version)) {
          throw new Error(
            `Invalid version '${version}'. Expected SemVer MAJOR.MINOR.PATCH.`,
          );
        }
        let maxPerRunAtomic: string | undefined;
        if (maxPerRun !== undefined) {
          const converted = parseUsdcToAtomic(maxPerRun);
          if (!converted) {
            throw new SpendPolicyError(
              "POLICY_INVALID",
              `Invalid --max-per-run '${maxPerRun}'. Expected a positive USDC amount (up to 6 decimals, e.g. 0.05).`,
            );
          }
          maxPerRunAtomic = converted;
        }
        let dailyCapAtomic: string | undefined;
        if (dailyCap !== undefined) {
          const converted = parseUsdcToAtomic(dailyCap);
          if (!converted) {
            throw new SpendPolicyError(
              "POLICY_INVALID",
              `Invalid --daily-cap '${dailyCap}'. Expected a positive USDC amount (up to 6 decimals, e.g. 0.50).`,
            );
          }
          dailyCapAtomic = converted;
        }
        let pricingModel: PricingModel | undefined;
        if (pricingModelArg !== undefined) {
          if (!isValidPricingModel(pricingModelArg)) {
            throw new SpendPolicyError(
              "POLICY_INVALID",
              `Invalid --pricing-model '${pricingModelArg}'. Expected PAY_PER_RUN or PAY_PER_RESULT.`,
            );
          }
          pricingModel = pricingModelArg;
        }

        const { provider, facetName } = parseFacetRef(facetArg, providerArg);
        const facet = await client.resolveFacet(facetName, {
          provider,
          ...(version ? { version } : {}),
        });
        if (!facet) {
          stderr(
            `POLICY_FACET_NOT_FOUND: Facet ${provider}/${facetName}${version ? `@${version}` : ""} not found in catalog.`,
          );
          return 1;
        }
        const policy = await policyStore.grant({
          facet,
          provider,
          facetName,
          ...(version ? { version } : {}),
          ...(pricingModel ? { pricingModel } : {}),
          ...(maxPerRunAtomic !== undefined ? { maxPerRunAtomic } : {}),
          ...(dailyCapAtomic !== undefined ? { dailyCapAtomic } : {}),
          ...(expires ? { expiresAt: expires } : {}),
        });
        const warnings = getPolicyGrantWarnings(policy);
        emit(
          { profile, policy, ...(warnings.length > 0 ? { warnings } : {}) },
          () => formatPolicyGrantText(profile, policy),
        );
        return 0;
      }

      if (subcommand === "show") {
        const filter = parseOptionalPolicyFilter(subRest);
        const result = await policyStore.show(filter);
        emit(result, () => formatPolicyShowText(result));
        return 0;
      }

      if (subcommand === "revoke") {
        const all = subRest.includes("--all");
        const filter = parseOptionalPolicyFilter(subRest);
        if (!all && !filter.provider && !filter.facetName && !filter.version) {
          stderr(
            "Usage: facet policy revoke (([--provider <provider>] --facet <provider/facet-name|facet-name>) [--version <semver>] | --all) [--profile <name>] [--json]",
          );
          return 1;
        }
        const result = await policyStore.revoke({
          ...filter,
          ...(all ? { all: true } : {}),
        });
        emit(result, () => formatPolicyRevokeText(profile, result));
        return 0;
      }

      if (subcommand === "prune") {
        const all = subRest.includes("--all");
        const filter = parseOptionalPolicyFilter(subRest);
        const result = await policyStore.prune({
          ...filter,
          ...(all ? { all: true } : {}),
        });
        emit(result, () => formatPolicyPruneText(profile, result));
        return 0;
      }

      stderr(
        "Usage: facet policy <grant|show|revoke|prune> [--profile <name>] [--json]",
      );
      return 1;
    }

    if (command === "mcp") {
      const [subcommand, clientArg, ...subRest] = rest;
      const profile = resolveProfileName(argValue(subRest, "--profile"), env);
      const origin = argValue(subRest, "--origin");
      const mcpVersion = argValue(subRest, "--mcp-version");
      if (!clientArg || !isMcpClientName(clientArg)) {
        stderr(
          "Usage: facet mcp <install|config> <codex|claude|antigravity> [--profile <name>] [--json]",
        );
        return 1;
      }
      const mcpOptions = {
        profile,
        ...(origin ? { origin } : {}),
        ...(mcpVersion ? { mcpVersion } : {}),
      };
      if (subcommand === "config") {
        const spec = buildFacetMcpSpec(mcpOptions);
        emit({ client: clientArg, profile, spec }, () =>
          renderMcpConfigSnippet(clientArg, mcpOptions),
        );
        return 0;
      }
      if (subcommand === "install") {
        const result = await installMcpClient(clientArg, {
          ...mcpOptions,
          ...(env.HOME ? { homeDir: env.HOME } : {}),
        });
        emit(result, () => formatMcpInstallText(result));
        return 0;
      }
      stderr(
        "Usage: facet mcp <install|config> <codex|claude|antigravity> [--profile <name>] [--json]",
      );
      return 1;
    }

    if (command === "search") {
      const query = rest[0] && !rest[0].startsWith("--") ? rest[0] : "";
      const rawType = argValue(rest, "--type");
      if (rawType !== undefined && !isValidFacetType(rawType)) {
        throw new Error(
          `Invalid --type '${rawType}'. Expected API, ACTOR, or AGENT.`,
        );
      }
      const type = rawType as FacetType | undefined;
      const category = argValue(rest, "--category");
      const facets = await client.searchFacets({ query, type, category });
      emit({ facets }, () => formatFacetSearchText(facets));
      return 0;
    }

    if (command === "inspect") {
      const facetRefArg =
        rest[0] && !rest[0].startsWith("--")
          ? rest[0]
          : argValue(rest, "--facet");
      const providerArg = argValue(rest, "--provider");
      const versionArg = argValue(rest, "--version");
      if (!facetRefArg) {
        stderr(
          "Usage: facet inspect (<provider/facet-name> | --provider <provider> --facet <facet-name>) [--version <semver>] [--json]",
        );
        return 1;
      }
      const facet = await client.resolveFacet(facetRefArg, {
        ...(providerArg ? { provider: providerArg } : {}),
        ...(versionArg ? { version: versionArg } : {}),
      });
      if (!facet) {
        stderr(`NOT_FOUND: Facet ${facetRefArg} not found.`);
        return 1;
      }
      emit({ facet }, () => formatFacetInspectText(facet));
      return 0;
    }

    if (command === "escrow") {
      const [subcommand, runIdArg, ...subRest] = rest;
      const runId = runIdArg && !runIdArg.startsWith("--") ? runIdArg : argValue(rest, "--run-id");
      const contractAddress = argValue(rest, "--contract");
      const rpcUrl = argValue(rest, "--rpc-url");
      if (!runId || !["status", "reclaim"].includes(subcommand ?? "")) {
        stderr(
          "Usage: facet escrow <status|reclaim> <run-id> [--profile <name>] [--contract <addr>] [--rpc-url <url>] [--json]",
        );
        return 1;
      }
      if (subcommand === "status") {
        const snapshot = await readEscrowState(runId, {
          ...(rpcUrl ? { rpcUrl } : {}),
          ...(contractAddress ? { contractAddress } : {}),
          ...(deps.escrowClient ? { client: deps.escrowClient } : {}),
        });
        emit(snapshot, () => formatEscrowStatusText(snapshot));
        return 0;
      }
      const profile = resolveProfileName(argValue(subRest, "--profile"), env);
      const walletStore = deps.walletStore ?? new WalletStore({ profile });
      const spendLedger =
        deps.spendLedger ??
        new SpendLedger({ filePath: defaultSpendLedgerPath(env, profile) });
      const account = await walletStore.loadWalletAccount();
      const result = await reclaimExpiredEscrow(account, runId, {
        ...(rpcUrl ? { rpcUrl } : {}),
        ...(contractAddress ? { contractAddress } : {}),
        ...(deps.escrowClient ? { client: deps.escrowClient } : {}),
      });
      const pending = await spendLedger.list({ status: "PENDING" });
      let ledgerReleased = 0;
      for (const entry of pending) {
        if (entry.runId === runId) {
          await spendLedger.release(
            entry.runKey,
            "ESCROW_RECLAIMED_AFTER_EXPIRY",
          );
          ledgerReleased++;
        }
      }
      const payload = { ...result, ledgerReleased };
      emit(payload, () => formatEscrowReclaimText(payload));
      return 0;
    }

    if (command === "publish-actor") {
      const filePath = argValue(rest, "--file");
      if (!filePath) throw new Error("--file <actor-manifest.json> is required");
      const raw = JSON.parse(await readFile(filePath, "utf8")) as Parameters<
        FacetClient["publishActor"]
      >[0];
      const facet = await client.publishActor(raw);
      emit({ facet }, () => formatPublishActorText(facet));
      return 0;
    }

    stderr(formatCliHelpText());
    return 1;
  } catch (error) {
    const message = formatCliError(error);
    stderr(bridgeToken ? message.split(bridgeToken).join("[REDACTED]") : message);
    return 1;
  }
}

function isDirectEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectEntry()) {
  void runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
