import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { keccak256, toHex, verifyMessage, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  submitAgentFeedback,
  type FeedbackRpcClient,
} from "../src/reputation.js";
import { WalletStore } from "../src/wallet-store.js";

const account = privateKeyToAccount(`0x${"7".repeat(64)}`);
const origin = "https://staging.facet.briandev.space";
const runId = "b55dcf50-5e15-42df-9cf6-a480efd5157d";
const registry = "0x8004B663056A597Dffe9eCcC1965A193B7388713";
const hash = `0x${"a".repeat(64)}`;
const receiptHash = `0x${"b".repeat(64)}`;
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })),
  );
});
async function fixture() {
  const journalDir = await mkdtemp(join(tmpdir(), "facet-feedback-"));
  dirs.push(journalDir);
  const proof = {
    schemaVersion: "facet.agent-feedback/v1",
    runId,
    agent: {
      provider: "tai-hung-dev",
      facetName: "market-agent",
      version: "1.0.0",
    },
    invokeUrl: `${origin}/v1/facets/tai-hung-dev/market-agent/versions/1.0.0/invoke`,
    chainId: 43113,
    erc8004TokenId: "42",
    reputationRegistry: registry,
    payer: account.address.toLowerCase(),
    paymentTxHash: hash,
    receiptTxHash: receiptHash,
    score: 90,
    comment: "Useful",
  };
  let proofBytes = JSON.stringify(proof);
  const uri = `${origin}/v1/agents/feedback/${runId}.json`;
  const prepared = {
    chainId: 43113,
    contractAddress: registry,
    tokenId: "42",
    feedbackUri: uri,
    feedbackHash: keccak256(toHex(proofBytes)),
    calldataArgs: [
      "42",
      "90",
      0,
      "facet",
      "",
      proof.invokeUrl,
      uri,
      keccak256(toHex(proofBytes)),
    ],
  };
  const expiresAt = new Date(Date.now() + 200000).toISOString();
  const challenge = {
    challengeId: runId,
    expiresAt,
    message: [
      "FACET_AGENT_FEEDBACK",
      `origin:${origin}`,
      "chainId:43113",
      `runId:${runId}`,
      "score:90",
      `commentHash:${keccak256(toHex("Useful"))}`,
      `nonce:0x${"c".repeat(64)}`,
      `expiresAt:${expiresAt}`,
    ].join("\n"),
  };
  const fetcher = vi.fn(
    async (url: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      if (path === `/v1/runs/${runId}`)
        return Response.json({
          runId,
          ...proof.agent,
          facetType: "AGENT",
          status: "SUCCEEDED",
          payment: {
            status: "settled",
            network: "eip155:43113",
            transaction: hash,
            payer: account.address,
            providerPayTo: "0x9265c1c87fC5fb3C72Dc68b4D3A005dE1E22C3cf",
          },
          receipt: { paymentTxHash: hash, receiptTxHash: receiptHash },
        });
      if (path.includes("/catalog/"))
        return Response.json({
          facet: {
            ...proof.agent,
            facetType: "AGENT",
            agentMeta: {
              erc8004ChainId: 43113,
              erc8004Registry: "0x8004A818BFB912233c491871b3d84c89A494BD9e",
              erc8004TokenId: "42",
              registryVerified: true,
            },
          },
        });
      if (path.endsWith("/challenge")) return Response.json(challenge);
      if (path.endsWith("/prepare")) {
        const body = JSON.parse(String(init?.body));
        expect(body.address).toBe(account.address);
        expect(
          await verifyMessage({
            address: account.address,
            message: challenge.message,
            signature: body.signature,
          }),
        ).toBe(true);
        return Response.json(prepared);
      }
      if (path.endsWith(".json")) return new Response(proofBytes);
      if (path.endsWith("/confirm")) {
        const body = JSON.parse(String(init?.body));
        return Response.json({ ...body, verified: true });
      }
      throw new Error(`Unexpected path ${path}`);
    },
  );
  let mined = false;
  const rpc: FeedbackRpcClient = {
    getChainId: vi.fn(async () => 43113),
    signTransaction: vi.fn(async (_signer, request) => {
      expect(request.address).toBe(registry);
      return "0x1234" as Hex;
    }),
    getReceipt: vi.fn(async (txHash) =>
      mined
        ? { transactionHash: txHash, status: "success", to: registry }
        : null,
    ),
    broadcast: vi.fn(async (raw) => {
      mined = true;
      return keccak256(raw);
    }),
    waitForReceipt: vi.fn(async (txHash) => ({
      transactionHash: txHash,
      status: "success",
      to: registry,
    })),
  };
  const walletStore = new WalletStore({
    profile: "research",
    backend: {
      hasSecret: async () => true,
      setSecret: async () => {},
      getSecret: async () => `0x${"7".repeat(64)}`,
    },
  });
  return {
    options: {
      runId,
      score: 90,
      comment: "Useful",
      origin,
      profile: "research",
    },
    deps: { fetch: fetcher, walletStore, rpc, journalDir },
    rpc,
    prepared,
    challenge,
    proof,
    setProof: (value: typeof proof) => {
      proofBytes = JSON.stringify(value);
      prepared.feedbackHash = keccak256(toHex(proofBytes));
      prepared.calldataArgs[7] = prepared.feedbackHash;
    },
  };
}
it.each([-1, 101, 1.2, NaN])(
  "rejects invalid score %s before signing",
  async (score) => {
    const f = await fixture();
    await expect(
      submitAgentFeedback({ ...f.options, score }, f.deps),
    ).rejects.toThrow(/score/i);
    expect(f.rpc.signTransaction).not.toHaveBeenCalled();
  },
);
it("submits fixed registry, signs selected wallet challenge, privately journals before broadcast and retries only existing tx", async () => {
  const f = await fixture();
  const result = await submitAgentFeedback(f.options, f.deps);
  expect(result).toEqual({
    txHash: keccak256("0x1234"),
    explorerUrl: `https://testnet.snowtrace.io/tx/${keccak256("0x1234")}`,
  });
  expect(await submitAgentFeedback(f.options, f.deps)).toEqual(result);
  expect(f.rpc.signTransaction).toHaveBeenCalledTimes(1);
  expect(f.rpc.broadcast).toHaveBeenCalledTimes(1);
});
it.each([
  "chainId",
  "contractAddress",
  "tokenId",
  "feedbackHash",
  "calldataArgs",
])("rejects prepared %s tampering", async (field) => {
  const f = await fixture();
  (f.prepared as Record<string, unknown>)[field] =
    field === "chainId" ? 1 : field === "calldataArgs" ? [] : "0xdead";
  await expect(submitAgentFeedback(f.options, f.deps)).rejects.toThrow(
    /feedback|prepared|proof/i,
  );
  expect(f.rpc.signTransaction).not.toHaveBeenCalled();
});
it("refuses arbitrary upstream challenge before signing", async () => {
  const f = await fixture();
  f.challenge.message = "Sign anything";
  await expect(submitAgentFeedback(f.options, f.deps)).rejects.toThrow(
    /challenge/i,
  );
  expect(f.rpc.signTransaction).not.toHaveBeenCalled();
});
it("rejects proof payer mismatch even with matching hash", async () => {
  const f = await fixture();
  f.setProof({ ...f.proof, payer: registry });
  await expect(submitAgentFeedback(f.options, f.deps)).rejects.toThrow(
    /proof/i,
  );
  expect(f.rpc.signTransaction).not.toHaveBeenCalled();
});
it("reports insufficient native gas as AVAX", async () => {
  const f = await fixture();
  vi.mocked(f.rpc.signTransaction).mockRejectedValue(
    new Error("insufficient funds for gas"),
  );
  await expect(submitAgentFeedback(f.options, f.deps)).rejects.toThrow(/AVAX/);
});
it("keeps signed bytes through ambiguous broadcast failure without signing another nonce", async () => {
  const f = await fixture();
  vi.mocked(f.rpc.broadcast).mockRejectedValueOnce(
    new Error("network timeout"),
  );
  await expect(submitAgentFeedback(f.options, f.deps)).rejects.toThrow();
  await submitAgentFeedback(f.options, f.deps);
  expect(f.rpc.signTransaction).toHaveBeenCalledTimes(1);
  expect(vi.mocked(f.rpc.broadcast).mock.calls).toEqual([
    ["0x1234"],
    ["0x1234"],
  ]);
});
it("persists private signed bytes before broadcast and resumes a pre-broadcast crash", async () => {
  const f = await fixture();
  vi.mocked(f.rpc.broadcast).mockImplementationOnce(async () => {
    const [name] = (await readdir(f.deps.journalDir)).filter((n) =>
      n.endsWith(".json"),
    );
    const path = join(f.deps.journalDir, name!);
    const saved = JSON.parse(await readFile(path, "utf8"));
    expect(saved.entries[saved.active].raw).toBe("0x1234");
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await stat(f.deps.journalDir)).mode & 0o777).toBe(0o700);
    throw new Error("crash before broadcast");
  });
  await expect(submitAgentFeedback(f.options, f.deps)).rejects.toThrow(
    "crash before broadcast",
  );
  await submitAgentFeedback(f.options, f.deps);
  expect(f.rpc.signTransaction).toHaveBeenCalledTimes(1);
});
it("reconciles lost broadcast ACK and confirm outage without broadcasting again", async () => {
  const f = await fixture();
  // The transaction was accepted even though the broadcaster lost its ACK.
  vi.mocked(f.rpc.broadcast)
    .mockReset()
    .mockImplementationOnce(async () => {
      vi.mocked(f.rpc.getReceipt).mockResolvedValue({
        transactionHash: keccak256("0x1234"),
        status: "success",
        to: registry,
      });
      throw new Error("lost ACK");
    });
  const original = f.deps.fetch.getMockImplementation()!;
  let failConfirm = true;
  f.deps.fetch.mockImplementation(async (url, init) => {
    if (String(url).endsWith("/confirm") && failConfirm)
      return new Response("", { status: 503 });
    return original(url, init);
  });
  await expect(submitAgentFeedback(f.options, f.deps)).rejects.toThrow("503");
  failConfirm = false;
  await submitAgentFeedback(f.options, f.deps);
  expect(f.rpc.signTransaction).toHaveBeenCalledTimes(1);
  expect(f.rpc.broadcast).toHaveBeenCalledTimes(1);
});
it("rejects changed score/comment and blocks a different run while signed feedback is unresolved", async () => {
  const f = await fixture();
  vi.mocked(f.rpc.broadcast).mockRejectedValue(new Error("offline"));
  await expect(submitAgentFeedback(f.options, f.deps)).rejects.toThrow(
    "offline",
  );
  await expect(
    submitAgentFeedback({ ...f.options, score: 99 }, f.deps),
  ).rejects.toThrow(/payload changed/);
  await expect(
    submitAgentFeedback(
      { ...f.options, runId: "c55dcf50-5e15-42df-9cf6-a480efd5157d" },
      f.deps,
    ),
  ).rejects.toThrow(/previous feedback run/);
  expect(f.rpc.signTransaction).toHaveBeenCalledTimes(1);
});
it("serializes concurrent different runs for the same wallet", async () => {
  const f = await fixture();
  let release!: () => void;
  let started!: () => void;
  const pending = new Promise<void>((resolve) => {
      release = resolve;
    }),
    ready = new Promise<void>((resolve) => {
      started = resolve;
    });
  const original = f.rpc.signTransaction;
  vi.mocked(f.rpc.signTransaction).mockImplementationOnce(async () => {
    started();
    await pending;
    return "0x1234";
  });
  const first = submitAgentFeedback(f.options, f.deps);
  await ready;
  try {
    await expect(
      submitAgentFeedback(
        { ...f.options, runId: "c55dcf50-5e15-42df-9cf6-a480efd5157d" },
        f.deps,
      ),
    ).rejects.toThrow(/wallet is locked/);
  } finally {
    release();
  }
  await first;
  expect(original).toHaveBeenCalledTimes(1);
});
it.each([
  "score",
  "comment",
  "runId",
  "invokeUrl",
  "paymentTxHash",
  "receiptTxHash",
  "erc8004TokenId",
  "reputationRegistry",
])("rejects independently rehashed proof %s mismatch", async (field) => {
  const f = await fixture();
  f.setProof({ ...f.proof, [field]: field === "score" ? 99 : "wrong" });
  await expect(submitAgentFeedback(f.options, f.deps)).rejects.toThrow(/proof/);
  expect(f.rpc.signTransaction).not.toHaveBeenCalled();
});
it("rejects server confirmed:true instead of the current verified:true contract", async () => {
  const f = await fixture(),
    original = f.deps.fetch.getMockImplementation()!;
  f.deps.fetch.mockImplementation(async (url, init) =>
    String(url).endsWith("/confirm")
      ? Response.json({ runId, txHash: keccak256("0x1234"), confirmed: true })
      : original(url, init),
  );
  await expect(submitAgentFeedback(f.options, f.deps)).rejects.toThrow(
    /confirmation/,
  );
});
it("requires a successful local receipt before service confirmation", async () => {
  const f = await fixture();
  vi.mocked(f.rpc.waitForReceipt).mockResolvedValue({
    transactionHash: keccak256("0x1234"),
    status: "reverted",
    to: registry,
  });
  await expect(submitAgentFeedback(f.options, f.deps)).rejects.toThrow(
    /receipt/,
  );
  expect(
    f.deps.fetch.mock.calls.some(([url]) => String(url).endsWith("/confirm")),
  ).toBe(false);
});
