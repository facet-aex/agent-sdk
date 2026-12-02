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
async function setup() {
  const root = await mkdtemp(join(tmpdir(), "facet-auth-test-"));
  dirs.push(root);
  const source = join(root, "source");
  const runtime = join(root, "runtime");
  await mkdir(source);
  await mkdir(runtime);
  await writeFile(join(source, "auth.json"), '{"token":"initial-test"}');
  return { root, source, runtime };
}
it("copies only the chosen credential, persists valid refresh atomically, and leaves runtime caches out of the source", async () => {
  const f = await setup();
  const auth = await prepareAgentAuth("codex", f.source, f.runtime);
  expect(
    JSON.parse(await readFile(join(f.runtime, "auth.json"), "utf8")).token,
  ).toBe("initial-test");
  await writeFile(join(f.runtime, "auth.json"), '{"token":"refreshed-test"}');
  await writeFile(join(f.runtime, "models_cache.json"), "cache");
  expect(
    JSON.parse(await readFile(join(f.source, "auth.json"), "utf8")).token,
  ).toBe("initial-test");
  await auth.finish();
  expect(
    JSON.parse(await readFile(join(f.source, "auth.json"), "utf8")).token,
  ).toBe("refreshed-test");
  expect((await stat(join(f.source, "auth.json"))).mode & 0o777).toBe(0o600);
  expect(await readdir(f.source)).toEqual(["auth.json"]);
  const next = join(f.root, "next");
  await mkdir(next);
  const restarted = await prepareAgentAuth("codex", f.source, next);
  expect(
    JSON.parse(await readFile(join(next, "auth.json"), "utf8")).token,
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
      JSON.parse(await readFile(join(f.source, "auth.json"), "utf8")).token,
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
  await writeFile(
    join(f.runtime, "auth.json"),
    '{"tokens":{"access_token":"new-access-test","refresh_token":"new-refresh-test","id_token":"new-id-test"}}',
  );
  await expect(auth.assertSafeOutput("new-access-test")).rejects.toThrow(
    /protected credential/i,
  );
  await expect(auth.assertSafeOutput("new-refresh-test")).rejects.toThrow(
    /protected credential/i,
  );
  await expect(auth.assertSafeOutput("new-id-test")).rejects.toThrow(
    /protected credential/i,
  );
  await auth.finish();
});
it("does not overwrite credentials changed externally while a bridge owns the profile lock", async () => {
  const f = await setup();
  const auth = await prepareAgentAuth("codex", f.source, f.runtime);
  await writeFile(join(f.source, "auth.json"), '{"token":"external-refresh"}');
  await writeFile(join(f.runtime, "auth.json"), '{"token":"runtime-refresh"}');
  await expect(auth.finish()).rejects.toThrow(/original is preserved/i);
  expect(
    JSON.parse(await readFile(join(f.source, "auth.json"), "utf8")).token,
  ).toBe("external-refresh");
});
