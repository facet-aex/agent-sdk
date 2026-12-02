import {
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  http,
  keccak256,
  parseAbi,
  toHex,
  TransactionReceiptNotFoundError,
  type Hex,
} from "viem";
import { avalancheFuji } from "viem/chains";
import type { PrivateKeyAccount } from "viem/accounts";
import { DEFAULT_FACET_ORIGIN, FUJI_RPC_URL } from "./fuji-wallet.js";
import {
  isValidFacetName,
  isValidSemver,
  isValidUsername,
} from "./identifiers.js";
import { WalletStore, resolveProfileName } from "./wallet-store.js";
import {
  defaultFeedbackJournalDir,
  feedbackStorageKey,
  withFeedbackJournal,
} from "./reputation-store.js";

export const AGENT_REPUTATION_REGISTRY =
  "0x8004B663056A597Dffe9eCcC1965A193B7388713" as const;
export const AGENT_IDENTITY_REGISTRY =
  "0x8004A818BFB912233c491871b3d84c89A494BD9e" as const;
const ABI = parseAbi([
  "function giveFeedback(uint256 agentId,int128 value,uint8 valueDecimals,string tag1,string tag2,string endpoint,string feedbackURI,bytes32 feedbackHash)",
]);
const HASH = /^0x[0-9a-fA-F]{64}$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
export interface AgentFeedbackOptions {
  runId: string;
  score: number;
  comment?: string;
  profile?: string;
  origin?: string;
}
export interface AgentFeedbackResult {
  txHash: Hex;
  explorerUrl: string;
}
export interface FeedbackTransaction {
  address: typeof AGENT_REPUTATION_REGISTRY;
  data: Hex;
  chainId: 43113;
}
export interface FeedbackReceipt {
  transactionHash: string;
  status: string;
  to: string | null;
}
export interface FeedbackRpcClient {
  getChainId(): Promise<number>;
  signTransaction(
    account: PrivateKeyAccount,
    request: FeedbackTransaction,
  ): Promise<Hex>;
  broadcast(raw: Hex): Promise<Hex>;
  getReceipt(hash: Hex): Promise<FeedbackReceipt | null>;
  waitForReceipt(hash: Hex): Promise<FeedbackReceipt>;
}
export interface AgentFeedbackDependencies {
  walletStore?: WalletStore;
  rpc?: FeedbackRpcClient;
  fetch?: typeof fetch;
  journalDir?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}
function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(`Invalid feedback ${message}.`);
}
function record(value: unknown): Record<string, any> {
  check(
    value && typeof value === "object" && !Array.isArray(value),
    "response",
  );
  return value as Record<string, any>;
}
function sameAddress(a: unknown, b: string): boolean {
  return (
    typeof a === "string" &&
    /^0x[0-9a-fA-F]{40}$/u.test(a) &&
    a.toLowerCase() === b.toLowerCase()
  );
}
export function createFeedbackRpcClient(
  rpcUrl = FUJI_RPC_URL,
): FeedbackRpcClient {
  const publicClient = createPublicClient({
    chain: avalancheFuji,
    transport: http(rpcUrl),
  });
  return {
    getChainId: () => publicClient.getChainId(),
    async signTransaction(account, request) {
      const client = createWalletClient({
        account,
        chain: avalancheFuji,
        transport: http(rpcUrl),
      });
      const tx = await client.prepareTransactionRequest({
        account,
        to: request.address,
        data: request.data,
        value: 0n,
      });
      const fee = tx.gas * (tx.maxFeePerGas ?? tx.gasPrice ?? 0n);
      if ((await publicClient.getBalance({ address: account.address })) < fee)
        throw new Error(
          "Insufficient AVAX for feedback gas on Avalanche. Fund native AVAX; USDC invocation policy does not cover gas.",
        );
      return client.signTransaction(tx);
    },
    broadcast: (raw) =>
      publicClient.sendRawTransaction({ serializedTransaction: raw }),
    async getReceipt(hash) {
      try {
        return await publicClient.getTransactionReceipt({ hash });
      } catch (error) {
        if (error instanceof TransactionReceiptNotFoundError) return null;
        throw error;
      }
    },
    waitForReceipt: (hash) =>
      publicClient.waitForTransactionReceipt({
        hash,
        confirmations: 1,
        timeout: 60_000,
      }),
  };
}

/** Submit feedback only for an already paid AGENT run. Comments and proofs are public. Uses native AVAX gas. */
export async function submitAgentFeedback(
  options: AgentFeedbackOptions,
  deps: AgentFeedbackDependencies = {},
): Promise<AgentFeedbackResult> {
  check(UUID.test(options.runId), "runId");
  check(
    Number.isInteger(options.score) &&
      options.score >= 0 &&
      options.score <= 100,
    "score: use an integer from 0 to 100",
  );
  check(
    options.comment === undefined ||
      (typeof options.comment === "string" &&
        Buffer.byteLength(options.comment, "utf8") <= 1000),
    "comment: maximum 1000 UTF-8 bytes (public)",
  );
  const env = deps.env ?? process.env,
    profile = resolveProfileName(options.profile, env);
  const url = new URL(
    options.origin ?? env.FACET_ORIGIN ?? DEFAULT_FACET_ORIGIN,
  );
  check(
    url.protocol === "https:" &&
      url.href === `${url.origin}/` &&
      !url.username &&
      !url.password,
    "origin: use an HTTPS origin",
  );
  const origin = url.origin,
    fetcher = deps.fetch ?? fetch,
    now = deps.now ?? Date.now;
  const wallet = deps.walletStore ?? new WalletStore({ profile });
  const account = await wallet.loadWalletAccount();
  const rpc = deps.rpc ?? createFeedbackRpcClient(env.FACET_FUJI_RPC_URL);
  check(
    (await rpc.getChainId()) === 43113,
    "chain: expected Avalanche chain 43113",
  );
  const request = async (path: string, body?: unknown, raw = false) => {
    const response = await fetcher(new URL(path, origin), {
      method: body === undefined ? "GET" : "POST",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
      headers: {
        accept: "application/json",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok)
      throw new Error(
        `Feedback service returned HTTP ${response.status}. Retry the same run and payload to reconcile.`,
      );
    const bytes = await response.text();
    check(Buffer.byteLength(bytes, "utf8") <= 64 * 1024, "response size");
    return raw ? bytes : record(JSON.parse(bytes));
  };
  const payload = {
    runId: options.runId,
    score: options.score,
    ...(options.comment !== undefined ? { comment: options.comment } : {}),
  };
  const fingerprint = feedbackStorageKey(
    JSON.stringify({ origin, ...payload }),
  );
  // One lock across ALL origins/profiles for this wallet and chain: nonce safety is a wallet concern.
  const key = feedbackStorageKey(`43113:${account.address.toLowerCase()}`);
  const entryKey = feedbackStorageKey(`${origin}:${options.runId}`);
  return withFeedbackJournal(
    deps.journalDir ?? defaultFeedbackJournalDir(env),
    key,
    async (journal, save) => {
      check(
        !journal.active || journal.active === entryKey,
        `pending wallet transaction: reconcile the previous feedback run first (${journal.active ? (journal.entries[journal.active]?.runId ?? "unknown run") : ""}).`,
      );
      let entry = journal.entries[entryKey];
      if (entry)
        check(
          entry.fingerprint === fingerprint &&
            /^0x(?:[0-9a-f]{2})+$/iu.test(entry.raw) &&
            keccak256(entry.raw) === entry.txHash,
          "journal payload changed or corrupt; retry the original score/comment",
        );
      if (!entry) {
        const run = record(await request(`/v1/runs/${options.runId}`));
        const payment = record(run.payment),
          receipt = record(run.receipt);
        check(
          run.runId === options.runId &&
            run.facetType === "AGENT" &&
            run.status === "SUCCEEDED" &&
            payment.status === "settled" &&
            payment.network === "eip155:43113",
          "run: requires a succeeded, settled AGENT run",
        );
        check(
          sameAddress(payment.payer, account.address) &&
            typeof payment.providerPayTo === "string" &&
            /^0x[0-9a-fA-F]{40}$/u.test(payment.providerPayTo) &&
            !sameAddress(payment.providerPayTo, account.address),
          "payer: selected wallet must be the verified buyer",
        );
        check(
          HASH.test(payment.transaction) &&
            HASH.test(receipt.receiptTxHash) &&
            receipt.paymentTxHash === payment.transaction,
          "confirmed payment and receipt",
        );
        check(
          isValidUsername(run.provider) &&
            isValidFacetName(run.facetName) &&
            isValidSemver(run.version),
          "run identity",
        );
        const path = `/v1/catalog/facets/${run.provider}/${run.facetName}/versions/${run.version}`;
        const facet = record(record(await request(path)).facet),
          meta = record(facet.agentMeta);
        check(
          facet.provider === run.provider &&
            facet.facetName === run.facetName &&
            facet.version === run.version &&
            facet.facetType === "AGENT" &&
            meta.registryVerified === true &&
            meta.erc8004ChainId === 43113 &&
            sameAddress(meta.erc8004Registry, AGENT_IDENTITY_REGISTRY) &&
            /^(0|[1-9][0-9]*)$/u.test(meta.erc8004TokenId),
          "catalog identity",
        );
        const challenge = record(
          await request("/v1/agents/feedback/challenge", payload),
        );
        const lines =
          typeof challenge.message === "string"
            ? challenge.message.split("\n")
            : [];
        const nonce = lines[6]?.slice("nonce:".length);
        const expires = Date.parse(challenge.expiresAt);
        const expected = [
          "FACET_AGENT_FEEDBACK",
          `origin:${origin}`,
          "chainId:43113",
          `runId:${options.runId}`,
          `score:${options.score}`,
          `commentHash:${keccak256(toHex(options.comment ?? ""))}`,
          `nonce:${nonce}`,
          `expiresAt:${challenge.expiresAt}`,
        ].join("\n");
        check(
          UUID.test(challenge.challengeId) &&
            HASH.test(nonce ?? "") &&
            challenge.message === expected &&
            expires > now() &&
            expires <= now() + 300_000,
          "challenge: unexpected action, origin, payload or expiry",
        );
        const signature = await account.signMessage({ message: expected });
        const prepared = record(
          await request("/v1/agents/feedback/prepare", {
            challengeId: challenge.challengeId,
            address: account.address,
            signature,
          }),
        );
        const feedbackUri = `${origin}/v1/agents/feedback/${options.runId}.json`;
        const invokeUrl = `${origin}/v1/facets/${run.provider}/${run.facetName}/versions/${run.version}/invoke`;
        check(
          prepared.chainId === 43113 &&
            sameAddress(prepared.contractAddress, AGENT_REPUTATION_REGISTRY) &&
            prepared.tokenId === meta.erc8004TokenId &&
            prepared.feedbackUri === feedbackUri &&
            HASH.test(prepared.feedbackHash),
          "prepared chain, registry, token, URI or hash",
        );
        const bytes = (await request(
          `/v1/agents/feedback/${options.runId}.json`,
          undefined,
          true,
        )) as string;
        check(keccak256(toHex(bytes)) === prepared.feedbackHash, "proof hash");
        const proof = record(JSON.parse(bytes)),
          agent = record(proof.agent);
        check(
          proof.schemaVersion === "facet.agent-feedback/v1" &&
            proof.runId === options.runId &&
            proof.chainId === 43113 &&
            proof.erc8004TokenId === meta.erc8004TokenId &&
            sameAddress(proof.reputationRegistry, AGENT_REPUTATION_REGISTRY) &&
            sameAddress(proof.payer, account.address) &&
            proof.score === options.score &&
            proof.comment === options.comment &&
            proof.invokeUrl === invokeUrl &&
            proof.paymentTxHash === payment.transaction &&
            proof.receiptTxHash === receipt.receiptTxHash &&
            agent.provider === run.provider &&
            agent.facetName === run.facetName &&
            agent.version === run.version,
          "proof identity, payer, evidence or payload",
        );
        const args = [
          meta.erc8004TokenId,
          String(options.score),
          0,
          "facet",
          "",
          invokeUrl,
          feedbackUri,
          prepared.feedbackHash,
        ];
        check(
          JSON.stringify(prepared.calldataArgs) === JSON.stringify(args),
          "prepared calldata arguments",
        );
        const data = encodeFunctionData({
          abi: ABI,
          functionName: "giveFeedback",
          args: [
            BigInt(meta.erc8004TokenId),
            BigInt(options.score),
            0,
            "facet",
            "",
            invokeUrl,
            feedbackUri,
            prepared.feedbackHash as Hex,
          ],
        });
        let raw: Hex;
        try {
          raw = await rpc.signTransaction(account, {
            address: AGENT_REPUTATION_REGISTRY,
            data,
            chainId: 43113,
          });
        } catch (error) {
          if (/insufficient.*funds/i.test(String(error)))
            throw new Error(
              "Insufficient AVAX for feedback gas on Avalanche. Fund native AVAX; USDC invocation policy does not cover gas.",
            );
          throw error;
        }
        entry = {
          runId: options.runId,
          origin,
          fingerprint,
          raw,
          txHash: keccak256(raw),
        };
        journal.entries[entryKey] = entry;
        journal.active = entryKey;
        await save(); // Signed bytes and deterministic hash MUST be durable before any network broadcast.
      }
      let receipt = await rpc.getReceipt(entry.txHash);
      if (!receipt) {
        try {
          check(
            (await rpc.broadcast(entry.raw)) === entry.txHash,
            "broadcast transaction hash",
          );
        } catch (error) {
          receipt = await rpc.getReceipt(entry.txHash);
          if (!receipt) throw error;
        }
        receipt ??= await rpc.waitForReceipt(entry.txHash);
      }
      check(
        receipt.transactionHash.toLowerCase() === entry.txHash.toLowerCase() &&
          receipt.status === "success" &&
          sameAddress(receipt.to, AGENT_REPUTATION_REGISTRY),
        "confirmed transaction receipt; a reverted transaction requires investigation",
      );
      const confirmed = record(
        await request("/v1/agents/feedback/confirm", {
          runId: options.runId,
          txHash: entry.txHash,
        }),
      );
      check(
        confirmed.verified === true &&
          confirmed.runId === options.runId &&
          confirmed.txHash === entry.txHash,
        "confirmation",
      );
      entry.confirmed = true;
      delete journal.active;
      await save();
      return {
        txHash: entry.txHash,
        explorerUrl: `https://testnet.snowtrace.io/tx/${entry.txHash}`,
      };
    },
  );
}
