import { containsProtectedValue } from "./agent-auth.js";
import {
  isValidFacetName,
  isValidSemver,
  isValidUsername,
} from "./identifiers.js";
import {
  AgentAdapterError,
  normalizeAgentResult,
  prepareAgentAdapter,
  runAgentAdapter,
  type AdapterDependencies,
  type AgentAdapterOptions,
  type AgentResult,
  type AgentTask,
  type PreparedAgentAdapter,
} from "./agent-adapters.js";
export interface AgentRef {
  provider: string;
  facetName: string;
  version: string;
}
export interface ConnectAgentOptions extends AgentAdapterOptions {
  agent: string;
  token: string;
  origin?: string;
}
export interface BridgeDependencies extends AdapterDependencies {
  fetch?: typeof fetch;
  random?: () => number;
  prepareAdapter?: typeof prepareAgentAdapter;
  runAdapter?: typeof runAgentAdapter;
}
export function parseVersionedAgentRef(text: string): AgentRef {
  const match = /^([^/@]+)\/([^/@]+)@([^/@]+)$/u.exec(text);
  if (
    !match ||
    !isValidUsername(match[1]) ||
    !isValidFacetName(match[2]) ||
    !isValidSemver(match[3])
  )
    throw new Error(
      "Expected immutable agent reference provider/facet-name@1.0.0",
    );
  return { provider: match[1], facetName: match[2], version: match[3] };
}
function originUrl(text = "https://facet.briandev.space"): string {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error("Agent origin must be an HTTPS origin");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/"
  )
    throw new Error(
      "Agent origin must be an HTTPS origin without credentials or a path",
    );
  return url.origin;
}
export function parseAgentConnectArgs(
  args: string[],
  env: NodeJS.ProcessEnv = {},
): ConnectAgentOptions & {
  tokenStdin?: boolean;
} {
  const values: Record<string, string> = {};
  const allowed = [
    "--agent",
    "--token",
    "--adapter",
    "--cmd",
    "--workdir",
    "--origin",
    "--auth-home",
  ];
  let tokenStdin = false;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === "--token-stdin") {
      if (tokenStdin) throw new Error("Duplicate agent flag");
      tokenStdin = true;
      continue;
    }
    if (!allowed.includes(flag)) throw new Error("Unknown agent connect flag");
    if (Object.hasOwn(values, flag))
      throw new Error("Duplicate agent connect flag");
    const value = args[++i];
    if (!value || value.startsWith("--"))
      throw new Error("Missing agent connect flag value");
    values[flag] = value;
  }
  if (!values["--agent"]) throw new Error("--agent is required");
  parseVersionedAgentRef(values["--agent"]);
  const adapter = values["--adapter"];
  if (adapter !== "codex" && adapter !== "claude" && adapter !== "cmd")
    throw new Error("--adapter must be codex, claude, or cmd");
  if (adapter === "cmd" ? !values["--cmd"] : Boolean(values["--cmd"]))
    throw new Error("--cmd is required only for the custom adapter");
  if (adapter !== "cmd" && !values["--auth-home"])
    throw new Error("--auth-home is required for Codex or Claude");
  if (tokenStdin && values["--token"])
    throw new Error("Choose --token-stdin or --token");
  const token = tokenStdin
    ? ""
    : (values["--token"] ?? env.FACET_BRIDGE_TOKEN ?? "");
  if (!tokenStdin && !token.trim())
    throw new Error("Provide --token-stdin, FACET_BRIDGE_TOKEN, or --token");
  return {
    agent: values["--agent"],
    adapter,
    token,
    tokenStdin,
    cmd: values["--cmd"],
    workdir: values["--workdir"],
    authHome: values["--auth-home"],
    origin: originUrl(values["--origin"]),
  };
}
class RelayError extends Error {
  constructor(
    message: string,
    public readonly retryable = false,
    public readonly status?: number,
  ) {
    super(message);
  }
}
function handle(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 160;
}
function parseTask(value: unknown): AgentTask {
  if (!value || typeof value !== "object")
    throw new RelayError("Invalid relay task");
  const v = value as Record<string, unknown>;
  if (
    !handle(v.leaseId) ||
    !(v.kind === "PAID"
      ? handle(v.runId) && v.previewRunId === undefined
      : v.kind === "PREVIEW" &&
        handle(v.previewRunId) &&
        v.runId === undefined) ||
    !Number.isFinite(v.timeoutSec) ||
    Number(v.timeoutSec) <= 0 ||
    Number(v.timeoutSec) > 300 ||
    typeof v.deadlineAt !== "string" ||
    !Number.isFinite(Date.parse(v.deadlineAt)) ||
    !Object.hasOwn(v, "input")
  )
    throw new RelayError("Invalid relay task");
  return {
    kind: v.kind as AgentTask["kind"],
    ...(v.kind === "PAID"
      ? { runId: v.runId as string }
      : { previewRunId: v.previewRunId as string }),
    leaseId: v.leaseId,
    input: v.input,
    timeoutSec: Number(v.timeoutSec),
    deadlineAt: v.deadlineAt,
  };
}
/** Outbound-only relay: heartbeat stays independent of long-poll, subprocess, and exact result replay. */
export async function connectAgent(
  options: ConnectAgentOptions,
  deps: BridgeDependencies = {},
): Promise<void> {
  const agent = parseVersionedAgentRef(options.agent),
    origin = originUrl(options.origin);
  if (!options.token.trim() || /[\r\n]/u.test(options.token))
    throw new Error("A valid bridge token is required");
  const stop = new AbortController();
  const cancel = () => stop.abort();
  deps.signal?.addEventListener("abort", cancel, { once: true });
  if (deps.signal?.aborted) cancel();
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  let runtime: PreparedAgentAdapter | undefined,
    active: AgentTask | undefined,
    fatal: Error | undefined,
    submitting = false,
    skipLeaseRenewal = false,
    nextHeartbeatAt = 0;
  const halt = (error: Error) => {
    fatal = error;
    stop.abort();
  };
  const sleep = (ms: number) =>
    new Promise<void>((resolve, reject) => {
      const abort = () => {
        clearTimeout(timer);
        reject(new Error("Bridge stopped"));
      };
      const timer = setTimeout(() => {
        stop.signal.removeEventListener("abort", abort);
        resolve();
      }, ms);
      stop.signal.addEventListener("abort", abort, { once: true });
      if (stop.signal.aborted) abort();
    });
  const backoff = (attempt: number) =>
    Math.min(
      30000,
      1000 *
        2 ** Math.min(attempt, 5) *
        (1 + (deps.random ?? Math.random)() * 0.25),
    );
  const request = async (
    path: string,
    body: string,
    budget: number,
  ): Promise<{
    status: number;
    body: unknown;
  }> => {
    if (path === "heartbeat") nextHeartbeatAt = Date.now() + 10000;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const aborted = () => controller.abort();
    stop.signal.addEventListener("abort", aborted, { once: true });
    if (stop.signal.aborted) controller.abort();
    let rejectCancellation: (error: Error) => void = () => {};
    const onAbort = () =>
      rejectCancellation(
        new RelayError("Relay request cancelled", !stop.signal.aborted),
      );
    const cancelled = new Promise<never>((_resolve, reject) => {
      rejectCancellation = reject;
      controller.signal.addEventListener("abort", onAbort, { once: true });
      if (controller.signal.aborted) onAbort();
    });
    timer = setTimeout(() => controller.abort(), budget);
    try {
      return await Promise.race([
        cancelled,
        (async () => {
          let response: Response;
          try {
            response = await (deps.fetch ?? fetch)(
              new URL(`/v1/agent-bridge/${path}`, origin),
              {
                method: "POST",
                headers: {
                  authorization: `Bearer ${options.token}`,
                  "content-type": "application/json",
                },
                body,
                signal: controller.signal,
                redirect: "error",
              },
            );
          } catch {
            throw new RelayError("Relay network request failed", true);
          }
          if (response.status === 401 || response.status === 403) {
            await response.body?.cancel();
            throw new RelayError(
              "Bridge token unauthorized: rotate the token in Agent Studio and reconnect",
            );
          }
          if (response.status === 409) {
            await response.body?.cancel();
            throw new RelayError(
              "Relay lease is stale or result conflicts; reconnect after inspecting the run",
              false,
              409,
            );
          }
          if (response.status === 429 || response.status >= 500) {
            await response.body?.cancel();
            throw new RelayError("Relay temporarily unavailable", true);
          }
          if (!response.ok) {
            await response.body?.cancel();
            throw new RelayError(
              `Relay rejected ${path} (HTTP ${response.status})`,
            );
          }
          if (response.status === 204) {
            await response.body?.cancel();
            return { status: 204, body: undefined };
          }
          const chunks: Uint8Array[] = [];
          let bytes = 0;
          const reader = response.body?.getReader();
          if (reader) {
            try {
              for (;;) {
                const part = await reader.read();
                if (part.done) break;
                bytes += part.value.byteLength;
                if (bytes > 640 * 1024) {
                  await reader.cancel();
                  throw new RelayError("Relay response too large");
                }
                chunks.push(part.value);
              }
            } finally {
              reader.releaseLock();
            }
          }
          const text = Buffer.concat(chunks).toString("utf8");
          let value: unknown;
          try {
            value = text ? JSON.parse(text) : undefined;
          } catch {
            throw new RelayError("Relay returned invalid JSON");
          }
          return { status: response.status, body: value };
        })(),
      ]);
    } catch (error) {
      if (error instanceof RelayError) throw error;
      throw new RelayError("Relay response interrupted", true);
    } finally {
      clearTimeout(timer);
      stop.signal.removeEventListener("abort", aborted);
      controller.signal.removeEventListener("abort", onAbort);
    }
  };
  const retry = async (path: string, body: string, budget: number) => {
    for (let attempt = 0; ; attempt++) {
      if (stop.signal.aborted) throw new RelayError("Bridge stopped");
      try {
        return await request(path, body, budget);
      } catch (error) {
        if (
          !(error instanceof RelayError) ||
          !error.retryable ||
          stop.signal.aborted
        )
          throw error;
        await sleep(backoff(attempt));
      }
    }
  };
  const heartbeat = async () => {
    let attempt = 0;
    while (!stop.signal.aborted) {
      try {
        await sleep(Math.max(0, nextHeartbeatAt - Date.now()));
      } catch {
        return;
      }
      const leased = active;
      try {
        await request(
          "heartbeat",
          JSON.stringify({
            agent,
            ...(leased && !skipLeaseRenewal ? { leaseId: leased.leaseId } : {}),
          }),
          5000,
        );
        attempt = 0;
      } catch (error) {
        if (stop.signal.aborted) return;
        // Completion may race an in-flight renewal. Once a result is serialized,
        // retry those exact bytes even if the now-terminal lease cannot renew.
        if (
          error instanceof RelayError &&
          error.status === 409 &&
          (leased !== active || submitting)
        ) {
          if (leased === active) skipLeaseRenewal = true;
        } else if (error instanceof RelayError && error.retryable) {
          nextHeartbeatAt = Date.now() + Math.min(10000, backoff(attempt++));
        } else {
          halt(error instanceof Error ? error : new Error("Heartbeat failed"));
          return;
        }
      }
    }
  };
  let beating: Promise<void> | undefined;
  try {
    runtime = await (deps.prepareAdapter ?? prepareAgentAdapter)(options, {
      ...deps,
      signal: stop.signal,
    });
    // Establish authenticated presence before claiming the first job.
    await retry("heartbeat", JSON.stringify({ agent }), 5000);
    beating = heartbeat();
    while (!stop.signal.aborted) {
      const response = await retry("poll", JSON.stringify({ agent }), 25000);
      if (stop.signal.aborted) break;
      if (response.status === 204) {
        await sleep(100);
        continue;
      }
      active = parseTask(
        (
          response.body as {
            task?: unknown;
          }
        )?.task,
      );
      let outcome: AgentResult;
      try {
        outcome = normalizeAgentResult(
          await (deps.runAdapter ?? runAgentAdapter)(active, runtime, {
            ...deps,
            signal: stop.signal,
          }),
        );
        const captured = JSON.stringify(outcome);
        if (containsProtectedValue(captured, [options.token]))
          throw new AgentAdapterError(
            "AGENT_CREDENTIAL_OUTPUT_BLOCKED",
            "Adapter output blocked to protect provider credentials",
          );
        await runtime.assertSafeOutput?.(captured);
      } catch (error) {
        if (stop.signal.aborted) break;
        const code =
          error instanceof AgentAdapterError
            ? error.code
            : "AGENT_EXECUTION_FAILED";
        outcome = {
          status: "FAILED",
          error: {
            code,
            message:
              error instanceof AgentAdapterError
                ? error.message
                : "Agent adapter failed; inspect the provider process locally",
          },
          logs: [],
        };
      }
      // Compute exactly once: uncertain delivery must never mutate lease, business result, or bytes.
      const body = JSON.stringify({
        agent,
        ...(active.kind === "PAID"
          ? { runId: active.runId }
          : { previewRunId: active.previewRunId }),
        leaseId: active.leaseId,
        ...outcome,
      });
      if (Buffer.byteLength(body) > 640 * 1024)
        throw new RelayError("Agent result request too large");
      submitting = true;
      await retry("result", body, 10000);
      active = undefined;
      submitting = false;
      skipLeaseRenewal = false;
    }
  } catch (error) {
    if (!stop.signal.aborted)
      fatal = error instanceof Error ? error : new Error("Agent bridge failed");
  } finally {
    stop.abort();
    try {
      await beating;
      await runtime?.dispose();
    } catch {
      fatal ??= new Error(
        "Agent cleanup failed; sign in again using the dedicated auth home before reconnecting",
      );
    } finally {
      process.removeListener("SIGINT", cancel);
      process.removeListener("SIGTERM", cancel);
      deps.signal?.removeEventListener("abort", cancel);
    }
  }
  if (fatal)
    throw new Error(fatal.message.split(options.token).join("[REDACTED]"));
}
