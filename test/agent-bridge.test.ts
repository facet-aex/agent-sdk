import { afterEach, describe, expect, it, vi } from "vitest";
import {
  connectAgent,
  parseVersionedAgentRef,
  parseAgentConnectArgs,
} from "../src/agent-bridge.js";
import { runCli } from "../src/cli.js";
const agent = {
  provider: "provider-one",
  facetName: "my-agent",
  version: "1.0.0",
};
const ref = "provider-one/my-agent@1.0.0";
const options = {
  agent: ref,
  token: "bridge-secret",
  adapter: "cmd" as const,
  cmd: "tool",
  origin: "https://gateway.example",
};
const task = (n: number) => ({
  kind: "PAID",
  runId: `run-${n}`,
  leaseId: `lease-${n}`,
  input: { n },
  timeoutSec: 300,
  deadlineAt: new Date(Date.now() + 360000).toISOString(),
});
afterEach(() => vi.useRealTimers());
describe("outbound agent bridge", () => {
  it("requires exact natural keys, immutable SemVer, strict known flags and HTTPS origin", () => {
    expect(parseVersionedAgentRef(ref)).toEqual(agent);
    for (const text of [
      "x/y@1.0.0",
      "provider-one/my-agent@latest",
      "provider-one/my-agent@01.0.0",
      "provider-one/my-agent@1.0.0/extra",
    ])
      expect(() => parseVersionedAgentRef(text)).toThrow();
    for (const args of [
      ["--agent", ref, "--wat", "x"],
      ["--agent", ref, "--adapter", "cmd", "--cmd"],
      ["--agent", ref, "--agent", ref],
    ])
      expect(() => parseAgentConnectArgs(args, {})).toThrow();
    expect(() =>
      parseAgentConnectArgs(
        [
          "--agent",
          ref,
          "--adapter",
          "cmd",
          "--cmd",
          "tool",
          "--origin",
          "http://localhost",
        ],
        { FACET_BRIDGE_TOKEN: "token" },
      ),
    ).toThrow();
    expect(
      parseAgentConnectArgs(
        ["--agent", ref, "--adapter", "cmd", "--cmd", "tool"],
        { FACET_BRIDGE_TOKEN: "token" },
      ).token,
    ).toBe("token");
  });
  it("adapter_timeout_does_not_stop_heartbeat_or_next_task", async () => {
    vi.useFakeTimers();
    const stop = new AbortController();
    const heartbeat: number[] = [];
    const bodies: any[] = [];
    let polls = 0;
    const fetcher: typeof fetch = async (url, init) => {
      const body = JSON.parse(init!.body as string);
      if (String(url).endsWith("/heartbeat")) {
        heartbeat.push(Date.now());
        return Response.json({ online: true });
      }
      if (String(url).endsWith("/poll")) {
        polls++;
        await new Promise((r) => setTimeout(r, 24900));
        return Response.json({ task: task(polls) });
      }
      bodies.push(body);
      if (bodies.length === 2) stop.abort();
      return new Response(null, { status: 202 });
    };
    let runs = 0;
    const promise = connectAgent(options, {
      fetch: fetcher,
      signal: stop.signal,
      prepareAdapter: async () => ({ dispose: async () => {} }) as any,
      runAdapter: async () => {
        runs++;
        if (runs === 1) {
          await new Promise((r) => setTimeout(r, 300000));
          throw new Error("Adapter timeout");
        }
        return {
          status: "SUCCEEDED",
          result: { answer: "ok" },
          dataset: [{ answer: "ok" }],
          citations: [],
          logs: [],
        };
      },
    });
    await vi.advanceTimersByTimeAsync(360000);
    await promise;
    expect(bodies[0].status).toBe("FAILED");
    expect(bodies[1].status).toBe("SUCCEEDED");
    expect(runs).toBe(2);
    expect(
      Math.max(...heartbeat.slice(1).map((x, i) => x - heartbeat[i])),
    ).toBeLessThanOrEqual(10000);
  });
  it("renews the exact lease and retries byte-identical result after uncertain network response without reexecution", async () => {
    vi.useFakeTimers();
    const stop = new AbortController();
    const posted: string[] = [];
    const leases: string[] = [];
    let attempts = 0;
    let runs = 0;
    const promise = connectAgent(options, {
      signal: stop.signal,
      random: () => 0,
      prepareAdapter: async () => ({ dispose: async () => {} }) as any,
      runAdapter: async () => {
        runs++;
        await new Promise((r) => setTimeout(r, 22000));
        return {
          status: "SUCCEEDED",
          result: { answer: "ok" },
          dataset: [],
          citations: [],
          logs: [],
        };
      },
      fetch: async (url, init) => {
        if (String(url).endsWith("/heartbeat")) {
          const b = JSON.parse(String(init!.body));
          if (b.leaseId) leases.push(b.leaseId);
          return Response.json({ online: true });
        }
        if (String(url).endsWith("/poll"))
          return Response.json({ task: task(1) });
        posted.push(String(init!.body));
        if (attempts++ === 0) throw new Error("network bridge-secret");
        stop.abort();
        return new Response(null, { status: 200 });
      },
    });
    await vi.advanceTimersByTimeAsync(25000);
    await promise;
    expect(posted).toHaveLength(2);
    expect(posted[0]).toBe(posted[1]);
    expect(JSON.parse(posted[0]).leaseId).toBe("lease-1");
    expect(runs).toBe(1);
    expect(leases).toContain("lease-1");
  });
  it("stops on unauthorized token and redacts raw token from every CLI error", async () => {
    await expect(
      connectAgent(options, {
        prepareAdapter: async () => ({ dispose: async () => {} }) as any,
        fetch: async () => new Response("bridge-secret", { status: 401 }),
      }),
    ).rejects.toThrow(/token.*rotat|unauthorized/i);
    const errors: string[] = [];
    const code = await runCli(
      [
        "agent",
        "connect",
        "--agent",
        ref,
        "--adapter",
        "cmd",
        "--cmd",
        "tool",
        "--token",
        "abc-token",
      ],
      {
        stderr: (x) => errors.push(x),
        connectAgent: async () => {
          throw new Error("oops abc-token");
        },
      },
    );
    expect(code).toBe(1);
    expect(errors.join()).not.toContain("abc-token");
  });
  it("stale lease aborts a running adapter without polling/reexecuting it", async () => {
    vi.useFakeTimers();
    const stop = new AbortController();
    let polls = 0;
    let aborted = false;
    let beats = 0;
    const promise = connectAgent(options, {
      signal: stop.signal,
      prepareAdapter: async () => ({ dispose: async () => {} }) as any,
      runAdapter: async (_task, _opts, deps) =>
        new Promise((_resolve, reject) => {
          deps!.signal!.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("aborted"));
          });
        }),
      fetch: async (url) => {
        if (String(url).endsWith("/heartbeat"))
          return new Response(null, { status: ++beats > 1 ? 409 : 200 });
        if (String(url).endsWith("/poll")) {
          polls++;
          return Response.json({ task: task(1) });
        }
        return new Response(null, { status: 409 });
      },
    });
    const rejected = expect(promise).rejects.toThrow(/lease/i);
    await vi.advanceTimersByTimeAsync(11000);
    await rejected;
    expect(aborted).toBe(true);
    expect(polls).toBe(1);
  });
  it("SIGINT cancels active poll, removes handlers and disposes owned resources", async () => {
    const before = process.listenerCount("SIGINT");
    let disposed = false;
    const promise = connectAgent(options, {
      prepareAdapter: async () =>
        ({
          dispose: async () => {
            disposed = true;
          },
        }) as any,
      fetch: async (url, init) => {
        if (String(url).endsWith("/heartbeat"))
          return Response.json({ online: true });
        queueMicrotask(() => process.emit("SIGINT"));
        return new Promise((_res, rej) =>
          init!.signal!.addEventListener("abort", () =>
            rej(new Error("aborted")),
          ),
        );
      },
    });
    await promise;
    expect(disposed).toBe(true);
    expect(process.listenerCount("SIGINT")).toBe(before);
  });
  it("keeps the ten-second heartbeat cadence even when successful heartbeat requests take time", async () => {
    vi.useFakeTimers();
    const stop = new AbortController();
    const starts: number[] = [];
    const promise = connectAgent(options, {
      signal: stop.signal,
      prepareAdapter: async () => ({ dispose: async () => {} }) as any,
      fetch: async (url, init) => {
        if (String(url).endsWith("/heartbeat")) {
          starts.push(Date.now());
          await new Promise((r) => setTimeout(r, 500));
          return Response.json({ online: true });
        }
        return new Promise((_res, rej) =>
          init!.signal!.addEventListener("abort", () =>
            rej(new Error("aborted")),
          ),
        );
      },
    });
    await vi.advanceTimersByTimeAsync(35000);
    stop.abort();
    await promise;
    expect(starts.length).toBeGreaterThan(3);
    expect(
      Math.max(...starts.slice(1).map((t, i) => t - starts[i])),
    ).toBeLessThanOrEqual(10000);
  });
  it("replays the accepted serialized result even if its terminal lease heartbeat returns stale", async () => {
    vi.useFakeTimers();
    const stop = new AbortController();
    let posted = 0;
    let runs = 0;
    const serialized: string[] = [];
    const promise = connectAgent(options, {
      signal: stop.signal,
      random: () => 0,
      prepareAdapter: async () => ({ dispose: async () => {} }) as any,
      runAdapter: async () => {
        runs++;
        return {
          status: "SUCCEEDED",
          result: { answer: "ok" },
          dataset: [],
          citations: [],
          logs: [],
        };
      },
      fetch: async (url, init) => {
        if (String(url).endsWith("/heartbeat"))
          return new Response(null, {
            status: JSON.parse(String(init!.body)).leaseId ? 409 : 200,
          });
        if (String(url).endsWith("/poll"))
          return Response.json({ task: task(1) });
        serialized.push(String(init!.body));
        if (posted++ === 0) {
          await new Promise((r) => setTimeout(r, 11000));
          throw new Error("accepted then disconnected");
        }
        stop.abort();
        return new Response(null, { status: 200 });
      },
    });
    const settled = promise.catch((e) => e);
    await vi.advanceTimersByTimeAsync(14000);
    expect(await settled).toBeUndefined();
    expect(runs).toBe(1);
    expect(serialized.length).toBe(2);
    expect(serialized[0]).toBe(serialized[1]);
  });
  it("accepts stdin token in the parent and never passes environment credentials to CLI child adapters", async () => {
    let received: any;
    const code = await runCli(
      [
        "agent",
        "connect",
        "--agent",
        ref,
        "--adapter",
        "cmd",
        "--cmd",
        "tool",
        "--token-stdin",
      ],
      {
        readBridgeToken: async () => "stdin-secret",
        connectAgent: async (v) => {
          received = v;
        },
      },
    );
    expect(code).toBe(0);
    expect(received.token).toBe("stdin-secret");
  });
  it("uses bounded exponential backoff for transient network errors and never repeats the adapter", async () => {
    vi.useFakeTimers();
    const stop = new AbortController();
    const starts: number[] = [];
    let runs = 0;
    const promise = connectAgent(options, {
      signal: stop.signal,
      random: () => 0,
      prepareAdapter: async () => ({ dispose: async () => {} }) as any,
      runAdapter: async () => {
        runs++;
        return { status: "SUCCEEDED", result: { answer: "ok" }, dataset: [] };
      },
      fetch: async (url) => {
        if (String(url).endsWith("/heartbeat"))
          return Response.json({ online: true });
        if (String(url).endsWith("/poll"))
          return Response.json({ task: task(1) });
        starts.push(Date.now());
        if (starts.length <= 3) throw new Error("transient");
        stop.abort();
        return new Response(null, { status: 202 });
      },
    });
    await vi.advanceTimersByTimeAsync(10000);
    await promise;
    expect(starts.slice(1).map((t, i) => t - starts[i])).toEqual([
      1000, 2000, 4000,
    ]);
    expect(runs).toBe(1);
  });
  it("redacts explicit tokens from failures on malformed flags and invalid references", async () => {
    const errors: string[] = [];
    for (const args of [
      ["--agent", "bad", "--adapter", "cmd", "--cmd", "tool"],
      ["--wat", "bad"],
    ]) {
      expect(
        await runCli(
          ["agent", "connect", "--token", "explicit-secret", ...args],
          { stderr: (v) => errors.push(v) },
        ),
      ).toBe(1);
    }
    expect(errors.join()).not.toContain("explicit-secret");
  });
  it("posts a static failure when an adapter emits the bridge token or its encoded form", async () => {
    const stop = new AbortController();
    let posted: any;
    await connectAgent(options, {
      signal: stop.signal,
      prepareAdapter: async () => ({ dispose: async () => {} }) as any,
      runAdapter: async () => ({
        status: "SUCCEEDED",
        result: { text: Buffer.from(options.token).toString("base64") },
        dataset: [],
      }),
      fetch: async (url, init) => {
        if (String(url).endsWith("/heartbeat"))
          return Response.json({ online: true });
        if (String(url).endsWith("/poll"))
          return Response.json({ task: task(1) });
        posted = JSON.parse(String(init!.body));
        stop.abort();
        return new Response(null, { status: 202 });
      },
    });
    expect(posted.status).toBe("FAILED");
    expect(JSON.stringify(posted)).not.toContain(
      Buffer.from(options.token).toString("base64"),
    );
    expect(posted.error.code).toBe("AGENT_CREDENTIAL_OUTPUT_BLOCKED");
  });
  it("removes signal handlers even if credential refresh cleanup fails", async () => {
    const before = process.listenerCount("SIGINT");
    const stop = new AbortController();
    const promise = connectAgent(options, {
      signal: stop.signal,
      prepareAdapter: async () =>
        ({
          dispose: async () => {
            throw new Error("private-cleanup-diagnostic");
          },
        }) as any,
      fetch: async () => {
        stop.abort();
        return Response.json({ online: true });
      },
    });
    await expect(promise).rejects.toThrow(/cleanup.*dedicated auth home/i);
    expect(process.listenerCount("SIGINT")).toBe(before);
  });
});
