import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rename, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
const MAX_CREDENTIAL_BYTES = 256 * 1024;
const LOCK_NAME = ".facet-bridge.lock";
const credentialError = () =>
  new Error(
    "Agent auth home must contain only a valid, bounded, regular provider-provisioned credential file",
  );
const persistError = () =>
  new Error(
    "Unable to persist refreshed agent credentials; the original is preserved. Sign in again using the dedicated auth home.",
  );
/** Bounded common representations only; this is not general filesystem or DLP isolation. */
export function containsProtectedValue(
  text: string,
  values: Iterable<string>,
): boolean {
  for (const value of values) {
    if (!value) continue;
    const forms = [
      value,
      Buffer.from(value).toString("base64"),
      Buffer.from(value).toString("base64url"),
      encodeURIComponent(value),
      JSON.stringify(value).slice(1, -1),
    ];
    if (forms.some((form) => text.includes(form))) return true;
  }
  return false;
}
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const nonempty = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

/** Only these credential forms are supported; arbitrary objects are not refreshes. */
function supportedCredential(
  value: unknown,
  adapter: "codex" | "claude",
): boolean {
  if (!object(value)) return false;
  if (adapter === "claude") {
    const oauth = value.claudeAiOauth;
    return (
      object(oauth) &&
      nonempty(oauth.accessToken) &&
      nonempty(oauth.refreshToken) &&
      typeof oauth.expiresAt === "number" &&
      Number.isFinite(oauth.expiresAt) &&
      oauth.expiresAt > 0 &&
      Array.isArray(oauth.scopes) &&
      oauth.scopes.length > 0 &&
      oauth.scopes.every(nonempty)
    );
  }
  const mode = value.auth_mode;
  const tokens = value.tokens;
  const apiKey = nonempty(value.OPENAI_API_KEY);
  const oauth =
    object(tokens) &&
    nonempty(tokens.id_token) &&
    nonempty(tokens.access_token) &&
    nonempty(tokens.refresh_token) &&
    (tokens.account_id == null || nonempty(tokens.account_id));
  if (apiKey) return (mode == null || mode === "apikey") && tokens == null;
  return (
    (mode == null || mode === "chatgpt") &&
    value.OPENAI_API_KEY == null &&
    oauth
  );
}
async function credential(
  path: string,
  adapter: "codex" | "claude",
): Promise<Buffer> {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const info = await file.stat();
    if (!info.isFile() || info.size < 2 || info.size > MAX_CREDENTIAL_BYTES)
      throw credentialError();
    const bytes = Buffer.alloc(MAX_CREDENTIAL_BYTES + 1);
    let total = 0;
    while (total < bytes.length) {
      const part = await file.read(bytes, total, bytes.length - total, null);
      if (!part.bytesRead) break;
      total += part.bytesRead;
    }
    if (total > MAX_CREDENTIAL_BYTES) throw credentialError();
    const result = bytes.subarray(0, total);
    const value: unknown = JSON.parse(result.toString("utf8"));
    if (!supportedCredential(value, adapter)) throw credentialError();
    return result;
  } catch {
    throw credentialError();
  } finally {
    await file?.close();
  }
}
function collectSecrets(bytes: Buffer, secrets: Set<string>): void {
  const pending: unknown[] = [JSON.parse(bytes.toString("utf8"))];
  const keys = new Set([
    "token",
    "authtoken",
    "accesstoken",
    "refreshtoken",
    "idtoken",
    "apikey",
    "openaiapikey",
    "anthropicapikey",
    "secret",
  ]);
  while (pending.length) {
    const value = pending.pop();
    if (!value || typeof value !== "object") continue;
    for (const [key, child] of Object.entries(value)) {
      if (
        typeof child === "string" &&
        child &&
        keys.has(key.replace(/[^a-z]/giu, "").toLowerCase())
      )
        secrets.add(child);
      else if (child && typeof child === "object") pending.push(child);
    }
  }
}
export interface PreparedAgentAuth {
  assertSafeOutput(text: string): Promise<void>;
  finish(): Promise<void>;
}
/** Lock the explicit credential source for the whole bridge lifetime, never its personal config. */
export async function prepareAgentAuth(
  adapter: "codex" | "claude",
  sourceHome: string,
  runtimeHome: string,
): Promise<PreparedAgentAuth> {
  const name = adapter === "codex" ? "auth.json" : ".credentials.json";
  const source = join(sourceHome, name),
    runtime = join(runtimeHome, name);
  const lock = join(sourceHome, LOCK_NAME);
  try {
    await mkdir(lock, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      throw new Error(
        "Agent auth home is already in use. Stop the other bridge; remove .facet-bridge.lock only after confirming its process has exited.",
      );
    throw credentialError();
  }
  let released = false;
  const release = async () => {
    if (!released) {
      released = true;
      await rm(lock, { recursive: true });
    }
  };
  try {
    if (
      (await readdir(sourceHome)).some(
        (file) => file !== name && file !== LOCK_NAME,
      )
    )
      throw credentialError();
    const original = await credential(source, adapter);
    const output = await open(
      runtime,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      0o600,
    );
    try {
      await output.writeFile(original);
    } finally {
      await output.close();
    }
    const secrets = new Set<string>();
    collectSecrets(original, secrets);
    let finished = false;
    return {
      async assertSafeOutput(text) {
        let current: Buffer;
        try {
          current = await credential(runtime, adapter);
        } catch {
          throw new Error(
            "Agent credential state is invalid; reconnect using the dedicated auth home",
          );
        }
        collectSecrets(current, secrets);
        if (containsProtectedValue(text, secrets))
          throw new Error("Agent output contains a protected credential");
      },
      async finish() {
        if (finished) return;
        finished = true;
        let temporary: string | undefined;
        try {
          const current = await credential(runtime, adapter);
          if (!current.equals(original)) {
            // Never replace a missing, substituted, or invalid original credential.
            const sourceInfo = await lstat(source);
            if (!sourceInfo.isFile() || sourceInfo.isSymbolicLink())
              throw persistError();
            if (!(await credential(source, adapter)).equals(original))
              throw persistError();
            temporary = join(
              sourceHome,
              `.facet-credential-${randomUUID()}.tmp`,
            );
            const file = await open(
              temporary,
              constants.O_WRONLY |
                constants.O_CREAT |
                constants.O_EXCL |
                constants.O_NOFOLLOW,
              0o600,
            );
            try {
              await file.writeFile(current);
              await file.sync();
            } finally {
              await file.close();
            }
            await rename(temporary, source);
            temporary = undefined;
          }
        } catch {
          throw persistError();
        } finally {
          if (temporary) await rm(temporary, { force: true });
          await release();
          secrets.clear();
        }
      },
    };
  } catch (error) {
    await release();
    throw error instanceof Error ? error : credentialError();
  }
}
