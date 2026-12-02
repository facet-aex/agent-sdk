import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  writeFile,
  rm,
  symlink,
  stat,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it } from "vitest";
import { prepareAgentAuth } from "../src/agent-auth.js";
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});
function codexApiKey(key = "initial-test") {
  return {
    auth_mode: "apikey",
    OPENAI_API_KEY: key,
    tokens: null,
    last_refresh: null,
  };
}
function codexOAuth() {
  return {
    auth_mode: "chatgpt",
    OPENAI_API_KEY: null,
    tokens: {
      id_token: `${Buffer.from('{"alg":"RS256","typ":"JWT"}').toString("base64url")}.${Buffer.from('{"sub":"fake-user","email":"provider@example.invalid","https://api.openai.com/auth":{"chatgpt_account_id":"fake-account","chatgpt_plan_type":"plus"}}').toString("base64url")}.fake-signature`,
      access_token: "fake-access-token",
      refresh_token: "fake-refresh-token",
      account_id: "fake-account",
    },
    last_refresh: "2026-12-02T00:00:00.000Z",
  };
}
function claudeOAuth() {
  return {
    claudeAiOauth: {
      accessToken: "fake-claude-access",
      refreshToken: "fake-claude-refresh",
      expiresAt: 1893456000000,
      scopes: ["user:inference", "user:profile"],
      subscriptionType: "pro",
      rateLimitTier: "default_claude_pro",
    },
  };
}
async function setup(
  adapter: "codex" | "claude" = "codex",
  value: unknown = codexApiKey(),
) {
  const root = await mkdtemp(join(tmpdir(), "facet-auth-test-"));
  dirs.push(root);
  const source = join(root, "source");
  const runtime = join(root, "runtime");
  await mkdir(source);
  await mkdir(runtime);
  const name = adapter === "codex" ? "auth.json" : ".credentials.json";
  await writeFile(join(source, name), JSON.stringify(value));
  return { root, source, runtime, name };
}
it("copies only the chosen credential, persists valid refresh atomically, and leaves runtime caches out of the source", async () => {
  const f = await setup();
  const auth = await prepareAgentAuth("codex", f.source, f.runtime);
  expect(
    JSON.parse(await readFile(join(f.runtime, "auth.json"), "utf8"))
      .OPENAI_API_KEY,
  ).toBe("initial-test");
  await writeFile(
    join(f.runtime, "auth.json"),
    JSON.stringify(codexApiKey("refreshed-test")),
  );
  await writeFile(join(f.runtime, "models_cache.json"), "cache");
  expect(
    JSON.parse(await readFile(join(f.source, "auth.json"), "utf8"))
      .OPENAI_API_KEY,
  ).toBe("initial-test");
  await auth.finish();
  expect(
    JSON.parse(await readFile(join(f.source, "auth.json"), "utf8"))
      .OPENAI_API_KEY,
  ).toBe("refreshed-test");
  expect((await stat(join(f.source, "auth.json"))).mode & 0o777).toBe(0o600);
  expect(await readdir(f.source)).toEqual(["auth.json"]);
  const next = join(f.root, "next");
  await mkdir(next);
  const restarted = await prepareAgentAuth("codex", f.source, next);
  expect(
    JSON.parse(await readFile(join(next, "auth.json"), "utf8")).OPENAI_API_KEY,
  ).toBe("refreshed-test");
  await restarted.finish();
});
it("serializes concurrent bridges using the same provider auth home and releases the lock", async () => {
  const f = await setup();
  const first = await prepareAgentAuth("codex", f.source, f.runtime);
  const next = join(f.root, "next");
  await mkdir(next);
  await expect(prepareAgentAuth("codex", f.source, next)).rejects.toThrow(
    /already in use/i,
  );
  await first.finish();
  const second = await prepareAgentAuth("codex", f.source, next);
  await second.finish();
});
it.each(["missing", "corrupt", "oversized", "symlink"])(
  "preserves source credentials on %s runtime refresh, releases lock, and emits a static actionable error",
  async (mode) => {
    const f = await setup();
    const auth = await prepareAgentAuth("codex", f.source, f.runtime);
    const credential = join(f.runtime, "auth.json");
    if (mode === "missing") await rm(credential);
    else if (mode === "corrupt")
      await writeFile(credential, "private credential diagnostic");
    else if (mode === "oversized")
      await writeFile(credential, "x".repeat(262145));
    else {
      await rm(credential);
      await symlink(join(f.source, "auth.json"), credential);
    }
    await expect(auth.finish()).rejects.toThrow(
      "Unable to persist refreshed agent credentials; the original is preserved. Sign in again using the dedicated auth home.",
    );
    expect(
      JSON.parse(await readFile(join(f.source, "auth.json"), "utf8"))
        .OPENAI_API_KEY,
    ).toBe("initial-test");
    expect(await readdir(f.source)).toEqual(["auth.json"]);
  },
);
it("never follows a credential symlink or imports config, hooks, or MCP from the source", async () => {
  const f = await setup();
  await writeFile(join(f.source, "config.toml"), "hooks");
  await expect(prepareAgentAuth("codex", f.source, f.runtime)).rejects.toThrow(
    /credential.*only|only.*credential/i,
  );
  await rm(join(f.source, "config.toml"));
  await rm(join(f.source, "auth.json"));
  await symlink(join(f.root, "missing"), join(f.source, "auth.json"));
  await expect(prepareAgentAuth("codex", f.source, f.runtime)).rejects.toThrow(
    /credential/i,
  );
  expect(await readdir(f.source)).toEqual(["auth.json"]);
});
it("blocks original and refreshed credential strings and common encoded forms before result upload", async () => {
  const f = await setup();
  const auth = await prepareAgentAuth("codex", f.source, f.runtime);
  for (const secret of [
    "initial-test",
    Buffer.from("initial-test").toString("base64"),
    encodeURIComponent("initial-test"),
  ])
    await expect(
      auth.assertSafeOutput(JSON.stringify({ result: secret })),
    ).rejects.toThrow(/protected credential/i);
  const updated = codexOAuth();
  updated.tokens.access_token = "new-access-test";
  updated.tokens.refresh_token = "new-refresh-test";
  await writeFile(join(f.runtime, "auth.json"), JSON.stringify(updated));
  await expect(auth.assertSafeOutput("new-access-test")).rejects.toThrow(
    /protected credential/i,
  );
  await expect(auth.assertSafeOutput("new-refresh-test")).rejects.toThrow(
    /protected credential/i,
  );
  await expect(auth.assertSafeOutput(updated.tokens.id_token)).rejects.toThrow(
    /protected credential/i,
  );
  await auth.finish();
});
it("does not overwrite credentials changed externally while a bridge owns the profile lock", async () => {
  const f = await setup();
  const auth = await prepareAgentAuth("codex", f.source, f.runtime);
  await writeFile(
    join(f.source, "auth.json"),
    JSON.stringify(codexApiKey("external-refresh")),
  );
  await writeFile(
    join(f.runtime, "auth.json"),
    JSON.stringify(codexApiKey("runtime-refresh")),
  );
  await expect(auth.finish()).rejects.toThrow(/original is preserved/i);
  expect(
    JSON.parse(await readFile(join(f.source, "auth.json"), "utf8"))
      .OPENAI_API_KEY,
  ).toBe("external-refresh");
});

const invalidCredentials: Array<["codex" | "claude", string, unknown]> = [
  ["codex", "empty object", {}],
  ["codex", "wrong shape", { token: "unrelated-object" }],
  ["codex", "empty API key", { OPENAI_API_KEY: "  " }],
  [
    "codex",
    "incomplete OAuth",
    { auth_mode: "chatgpt", tokens: { access_token: "only-access" } },
  ],
  [
    "codex",
    "missing OAuth refresh",
    { ...codexOAuth(), tokens: { ...codexOAuth().tokens, refresh_token: "" } },
  ],
  ["codex", "contradictory mode", { ...codexApiKey(), auth_mode: "chatgpt" }],
  ["claude", "empty object", {}],
  ["claude", "wrong shape", { accessToken: "wrong-top-level" }],
  [
    "claude",
    "incomplete OAuth",
    { claudeAiOauth: { accessToken: "only-access" } },
  ],
  [
    "claude",
    "empty refresh",
    { claudeAiOauth: { ...claudeOAuth().claudeAiOauth, refreshToken: "" } },
  ],
  [
    "claude",
    "invalid expiry",
    { claudeAiOauth: { ...claudeOAuth().claudeAiOauth, expiresAt: "wrong" } },
  ],
];
it.each(invalidCredentials)(
  "rejects %s %s source credentials before copying",
  async (adapter, _label, value) => {
    const f = await setup(adapter, value);
    await expect(
      prepareAgentAuth(adapter, f.source, f.runtime),
    ).rejects.toThrow(/credential/i);
    expect(await readdir(f.source)).toEqual([f.name]);
    expect(await readdir(f.runtime)).toEqual([]);
  },
);
it.each(invalidCredentials)(
  "preserves valid %s credentials after %s refresh",
  async (adapter, _label, value) => {
    const original = adapter === "codex" ? codexOAuth() : claudeOAuth();
    const f = await setup(adapter, original);
    const auth = await prepareAgentAuth(adapter, f.source, f.runtime);
    await writeFile(join(f.runtime, f.name), JSON.stringify(value));
    await expect(auth.finish()).rejects.toThrow(/original is preserved/i);
    expect(JSON.parse(await readFile(join(f.source, f.name), "utf8"))).toEqual(
      original,
    );
    expect(await readdir(f.source)).toEqual([f.name]);
  },
);
it.each([
  ["codex", codexApiKey()],
  ["codex", codexOAuth()],
  ["claude", claudeOAuth()],
] as const)(
  "copies and preserves a supported %s credential form",
  async (adapter, value) => {
    const f = await setup(adapter, value);
    const auth = await prepareAgentAuth(adapter, f.source, f.runtime);
    expect(JSON.parse(await readFile(join(f.runtime, f.name), "utf8"))).toEqual(
      value,
    );
    await auth.finish();
    expect(JSON.parse(await readFile(join(f.source, f.name), "utf8"))).toEqual(
      value,
    );
  },
);
