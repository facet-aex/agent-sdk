import { connectAgent } from "../src/agent-bridge.js";
import {
  mkdtemp,
  mkdir,
  writeFile,
  rm,
  readdir,
  realpath,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  runAgentAdapter,
  prepareAgentAdapter,
  normalizeAgentResult,
  parseAdapterCommand,
} from "../src/agent-adapters.js";
const dirs: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(
    dirs.splice(0).map((p) => rm(p, { recursive: true, force: true })),
  );
});
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "facet-adapter-test-"));
  dirs.push(dir);
  const workdir = join(dir, "work");
  const authHome = join(dir, "auth");
  await mkdir(workdir);
  await mkdir(authHome);
  await writeFile(
    join(authHome, "auth.json"),
    '{"auth_mode":"apikey","OPENAI_API_KEY":"fake-auth-test"}',
  );
  const claudeAuthHome = join(dir, "claude-auth");
  await mkdir(claudeAuthHome);
  await writeFile(
    join(claudeAuthHome, ".credentials.json"),
    '{"claudeAiOauth":{"accessToken":"fake-claude-access-test","refreshToken":"fake-claude-refresh-test","expiresAt":1893456000000,"scopes":["user:inference"]}}',
  );
  const script = join(dir, "fake.cjs");
  await writeFile(
    script,
    `const fs=require('fs'); const a=process.argv.slice(2);
if(a.includes('--version')) console.log(process.env.CLAUDE_CONFIG_DIR ? '2.1.0 (Claude Code)' : 'codex-cli 0.167.0');
else if(a.includes('--help')) console.log('--sandbox --skip-git-repo-check --ephemeral --ignore-user-config --ignore-rules --strict-config --json --config --cd --no-session-persistence --strict-mcp-config --mcp-config --output-format --tools --disallowedTools --permission-mode --setting-sources --disable-slash-commands --settings');
else if(a[0]==='login'||a[0]==='auth') console.log('{"loggedIn":true}');
else { let text=''; process.stdin.on('data',c=>text+=c); process.stdin.on('end',()=>{
const t=JSON.parse(text.startsWith('{')?text:text.slice(text.indexOf('\\n')+1)); const input=t.input;
if(input.mode==='credential-refresh')fs.writeFileSync(process.env.CODEX_HOME+'/auth.json',JSON.stringify({auth_mode:'apikey',OPENAI_API_KEY:'fresh-private-test'}));
const credential=process.env.CODEX_HOME?JSON.parse(fs.readFileSync(process.env.CODEX_HOME+'/auth.json','utf8')):null;
if(input.mode==='credential-stderr')console.error(credential.OPENAI_API_KEY);
if(input.mode==='credential-stdout')input.answer=credential.OPENAI_API_KEY;
if(input.mode==='credential-refresh')input.answer='fresh-private-test';
if(input.mode==='hang'){const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'}); fs.writeFileSync(input.pidFile,String(c.pid)); setInterval(()=>{},1000);}
else if(input.mode==='large') process.stdout.write('x'.repeat(600000));
else if(input.mode==='stderr') process.stderr.write('x'.repeat(70000));
else if(input.mode==='exit') { console.error('sensitive provider failure'); process.exitCode=1; }
else if(a[0]==='exec') {console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({result:{answer:input.answer||'ok'},dataset:[]})}}));}
else if(a.includes('--print')) console.log(JSON.stringify({type:'result',is_error:false,result:JSON.stringify({result:{answer:'claude'}})}));
else console.log(JSON.stringify({result:{answer:'custom'},dataset:[]})); }); }
`,
  );
  const calls: Array<{
    args: string[];
    options: any;
  }> = [];
  const spawnFake: typeof spawn = ((file: any, args: any, options: any) => {
    calls.push({ args, options });
    return spawn(process.execPath, [script, ...args], options);
  }) as typeof spawn;
  return { dir, workdir, authHome, claudeAuthHome, calls, spawnFake };
}
const task = (input: unknown = {}) => ({
  kind: "PAID" as const,
  runId: "run-1",
  leaseId: "lease-1",
  input,
  timeoutSec: 5,
  deadlineAt: new Date(Date.now() + 10000).toISOString(),
});
describe("agent adapter protocol and isolation", () => {
  it("preserves explicit empty datasets; derives a single row from the whole response only", () => {
    expect(
      normalizeAgentResult({ result: { answer: "ok" }, dataset: [] }).dataset,
    ).toEqual([]);
    expect(normalizeAgentResult({ result: { answer: "ok" } }).dataset).toEqual([
      { answer: "ok" },
    ]);
    expect(normalizeAgentResult({ result: "a whole answer" }).dataset).toEqual([
      { value: "a whole answer" },
    ]);
    expect(normalizeAgentResult({ result: null }).dataset).toEqual([]);
    expect(() => normalizeAgentResult({ result: {}, dataset: null })).toThrow();
    expect(() =>
      normalizeAgentResult(JSON.parse('{"result":{"__proto__":{}}}')),
    ).toThrow();
    expect(() =>
      normalizeAgentResult({
        result: {},
        citations: [{ label: "x", url: "http://unsafe" }],
      }),
    ).toThrow();
    expect(() => normalizeAgentResult({ result: "x".repeat(524288) })).toThrow(
      /large/i,
    );
  });
  it("parses provider command quoting without a shell; refuses interpolation and malformed commands", () => {
    expect(parseAdapterCommand('/usr/bin/tool --name "two words"')).toEqual([
      "/usr/bin/tool",
      "--name",
      "two words",
    ]);
    for (const cmd of [
      "",
      "tool | sh",
      "tool $(whoami)",
      "tool `id`",
      'tool "unterminated',
      "tool; other",
    ])
      expect(() => parseAdapterCommand(cmd)).toThrow();
  });
  it("runs Codex via stdin in read-only mode with isolated auth, no inherited environment or buyer args", async () => {
    const f = await fixture();
    const runtime = await prepareAgentAdapter(
      { adapter: "codex", workdir: f.workdir, authHome: f.authHome },
      {
        spawn: f.spawnFake,
        env: {
          PATH: process.env.PATH,
          FACET_BRIDGE_TOKEN: "secret",
          AWS_ACCESS_KEY_ID: "cloud",
          OPENAI_API_KEY: "key",
          HOME: "/personal",
        },
      },
    );
    try {
      const result = await runAgentAdapter(
        task({ answer: "buyer --dangerously-bypass-approvals-and-sandbox" }),
        runtime,
        { spawn: f.spawnFake },
      );
      expect(result.dataset).toEqual([]);
      const call = f.calls.find(
        (c) => c.args[0] === "exec" && !c.args.includes("--help"),
      )!;
      expect(call.args.slice(0, 5)).toEqual([
        "exec",
        "--sandbox",
        "read-only",
        "--skip-git-repo-check",
        "--ephemeral",
      ]);
      expect(call.args.join(" ")).not.toContain("buyer");
      expect(call.options.shell).toBe(false);
      expect(call.options.detached).toBe(true);
      expect(call.options.env).not.toHaveProperty("FACET_BRIDGE_TOKEN");
      expect(call.options.env).not.toHaveProperty("AWS_ACCESS_KEY_ID");
      expect(call.options.env).not.toHaveProperty("OPENAI_API_KEY");
      expect(call.options.env.HOME).not.toBe("/personal");
      expect(call.options.env.CODEX_HOME).not.toBe(await realpath(f.authHome));
      expect(call.options.env.CODEX_HOME).toContain("facet-agent-");
      expect(call.args).toContain("--ignore-user-config");
      expect(call.args).toContain("features.hooks=false");
    } finally {
      await runtime.dispose();
    }
    expect(await readdir(f.workdir)).toEqual([]);
  });
  it("owns omitted temporary workdir and removes it, preserving supplied directories", async () => {
    const runtime = await prepareAgentAdapter(
      { adapter: "cmd", cmd: "tool" },
      { env: { PATH: process.env.PATH } },
    );
    const dir = runtime.workdir;
    expect(await readdir(dir)).toEqual([]);
    await runtime.dispose();
    await expect(readdir(dir)).rejects.toThrow();
    const f = await fixture();
    const explicit = await prepareAgentAdapter(
      { adapter: "cmd", cmd: "tool", workdir: f.workdir },
      {},
    );
    await explicit.dispose();
    expect(await readdir(f.workdir)).toEqual([]);
  });
  it("rejects nonempty/project workdirs and nonisolated auth homes without opening credentials", async () => {
    const f = await fixture();
    await writeFile(join(f.workdir, ".env"), "project secret");
    await expect(
      prepareAgentAdapter(
        { adapter: "codex", workdir: f.workdir, authHome: f.authHome },
        { spawn: f.spawnFake },
      ),
    ).rejects.toThrow(/empty/i);
    await rm(join(f.workdir, ".env"));
    await writeFile(join(f.authHome, "config.toml"), "mcp_servers");
    await expect(
      prepareAgentAdapter(
        { adapter: "codex", workdir: f.workdir, authHome: f.authHome },
        { spawn: f.spawnFake },
      ),
    ).rejects.toThrow(/auth home/i);
    await expect(
      prepareAgentAdapter(
        { adapter: "codex", workdir: f.workdir },
        { spawn: f.spawnFake },
      ),
    ).rejects.toThrow(/auth.home/i);
  });
  it("fails unsupported capabilities and auth locally before accepting tasks", async () => {
    const f = await fixture();
    const badSpawn: typeof spawn = ((file: any, args: any, options: any) =>
      spawn(
        process.execPath,
        ["-e", "console.log('codex-cli 0.1.0')"],
        options,
      )) as typeof spawn;
    await expect(
      prepareAgentAdapter(
        { adapter: "codex", workdir: f.workdir, authHome: f.authHome },
        { spawn: badSpawn },
      ),
    ).rejects.toThrow(/unsupported/i);
  });
  it("maps Claude and custom final JSON to the same envelope", async () => {
    const f = await fixture();
    for (const adapter of ["claude", "cmd"] as const) {
      const runtime = await prepareAgentAdapter(
        {
          adapter,
          cmd: adapter === "cmd" ? "tool --fixed" : undefined,
          workdir: f.workdir,
          authHome: adapter === "claude" ? f.claudeAuthHome : undefined,
        },
        { spawn: f.spawnFake },
      );
      try {
        const result = await runAgentAdapter(task(), runtime, {
          spawn: f.spawnFake,
        });
        expect(result.result).toEqual({
          answer: adapter === "cmd" ? "custom" : "claude",
        });
      } finally {
        await runtime.dispose();
      }
    }
    const claude = f.calls.find((c) => c.args.includes("--print"))!;
    expect(claude.args).toEqual(
      expect.arrayContaining([
        "--strict-mcp-config",
        "--tools",
        "",
        "--permission-mode",
        "dontAsk",
        "--no-session-persistence",
        "--disable-slash-commands",
        "--settings",
        '{"disableAllHooks":true}',
      ]),
    );
  });
  it.each(["large", "stderr", "exit"])(
    "fails cleanly on %s without including provider stderr",
    async (mode) => {
      const f = await fixture();
      const runtime = await prepareAgentAdapter(
        { adapter: "cmd", cmd: "tool", workdir: f.workdir },
        { spawn: f.spawnFake },
      );
      try {
        await expect(
          runAgentAdapter(task({ mode }), runtime, { spawn: f.spawnFake }),
        ).rejects.toThrow(mode === "exit" ? /exited/i : /large/i);
      } finally {
        await runtime.dispose();
      }
    },
  );
  it("timeout terminates the real fake-process descendant group", async () => {
    const f = await fixture();
    const runtime = await prepareAgentAdapter(
      { adapter: "cmd", cmd: "tool", workdir: f.workdir },
      { spawn: f.spawnFake },
    );
    const pidFile = join(f.dir, "pid");
    try {
      await expect(
        runAgentAdapter(
          { ...task({ mode: "hang", pidFile }), timeoutSec: 0.5 },
          runtime,
          { spawn: f.spawnFake },
        ),
      ).rejects.toThrow(/timeout/i);
      const { readFile } = await import("node:fs/promises");
      const pid = Number(await readFile(pidFile, "utf8"));
      await new Promise((r) => setTimeout(r, 100));
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      await runtime.dispose();
    }
  });
  it("validates and maps explicit failed custom results without exposing provider diagnostics", () => {
    expect(
      normalizeAgentResult({
        status: "FAILED",
        error: { code: "PROVIDER_FAILED", message: "private diagnostics" },
      }),
    ).toEqual({
      status: "FAILED",
      error: {
        code: "AGENT_EXECUTION_FAILED",
        message: "Agent adapter reported failure",
      },
      logs: [],
    });
  });
  it("cancels a running child process group when the parent aborts", async () => {
    const f = await fixture();
    const runtime = await prepareAgentAdapter(
      { adapter: "cmd", cmd: "tool", workdir: f.workdir },
      { spawn: f.spawnFake },
    );
    const stop = new AbortController();
    const pidFile = join(f.dir, "pid");
    const work = runAgentAdapter(task({ mode: "hang", pidFile }), runtime, {
      spawn: f.spawnFake,
      signal: stop.signal,
    });
    const rejected = expect(work).rejects.toThrow(/cancelled/i);
    const { readFile } = await import("node:fs/promises");
    let pid = 0;
    for (let i = 0; i < 50 && !pid; i++) {
      try {
        pid = Number(await readFile(pidFile, "utf8"));
      } catch {
        await new Promise((r) => setTimeout(r, 10));
      }
    }
    stop.abort();
    await rejected;
    await new Promise((r) => setTimeout(r, 100));
    expect(pid).toBeGreaterThan(0);
    expect(() => process.kill(pid, 0)).toThrow();
    await runtime.dispose();
  });
  it("uses the earlier absolute deadline instead of granting the full task timeout", async () => {
    const f = await fixture();
    const runtime = await prepareAgentAdapter(
      { adapter: "cmd", cmd: "tool", workdir: f.workdir },
      { spawn: f.spawnFake },
    );
    const started = Date.now();
    try {
      await expect(
        runAgentAdapter(
          {
            ...task({ mode: "hang", pidFile: join(f.dir, "pid") }),
            deadlineAt: new Date(Date.now() + 150).toISOString(),
          },
          runtime,
          { spawn: f.spawnFake },
        ),
      ).rejects.toThrow(/timeout/i);
      expect(Date.now() - started).toBeLessThan(1500);
    } finally {
      await runtime.dispose();
    }
  });
  it("rejects inherited ancestor skills even when the chosen child workdir is empty", async () => {
    const f = await fixture();
    await mkdir(join(f.dir, ".agents"));
    await expect(
      prepareAgentAdapter(
        { adapter: "cmd", cmd: "tool", workdir: f.workdir },
        {},
      ),
    ).rejects.toThrow(/inherit/i);
  });
  it("reports absent executable and failed isolated authentication without subprocess diagnostics", async () => {
    const f = await fixture();
    const missing: typeof spawn = ((_f: any, _a: any, opts: any) =>
      spawn("/missing/facet-test-cli", [], opts)) as typeof spawn;
    await expect(
      prepareAgentAdapter(
        { adapter: "codex", workdir: f.workdir, authHome: f.authHome },
        { spawn: missing },
      ),
    ).rejects.toThrow(/start/i);
    const failingAuth: typeof spawn = ((file: any, args: any, opts: any) =>
      args[0] === "login"
        ? spawn(
            process.execPath,
            [
              "-e",
              "console.error('private credential diagnostics');process.exit(1)",
            ],
            opts,
          )
        : f.spawnFake(file, args, opts)) as typeof spawn;
    await expect(
      prepareAgentAdapter(
        { adapter: "codex", workdir: f.workdir, authHome: f.authHome },
        { spawn: failingAuth },
      ),
    ).rejects.toThrow(/authentication preflight failed/i);
  });
  it.each(["credential-stdout", "credential-stderr", "credential-refresh"])(
    "blocks known provider credentials in %s before returning a result",
    async (mode) => {
      const f = await fixture();
      const runtime = await prepareAgentAdapter(
        { adapter: "codex", workdir: f.workdir, authHome: f.authHome },
        { spawn: f.spawnFake },
      );
      try {
        await expect(
          runAgentAdapter(task({ mode }), runtime, { spawn: f.spawnFake }),
        ).rejects.toThrow(/protect provider credentials/i);
      } finally {
        await runtime.dispose();
      }
    },
  );
  it("SIGINT stops the bridge and a running fake-process descendant group", async () => {
    const f = await fixture();
    const pidFile = join(f.dir, "pid");
    let disposedTask = false;
    const connected = connectAgent(
      {
        agent: "provider-one/my-agent@1.0.0",
        token: "only-parent-test-token",
        adapter: "cmd",
        cmd: "tool",
        workdir: f.workdir,
        origin: "https://gateway.example",
      },
      {
        spawn: f.spawnFake,
        fetch: async (url) => {
          if (String(url).endsWith("/heartbeat"))
            return Response.json({ online: true });
          if (String(url).endsWith("/poll"))
            return Response.json({ task: task({ mode: "hang", pidFile }) });
          disposedTask = true;
          return new Response(null, { status: 202 });
        },
      },
    );
    const { readFile } = await import("node:fs/promises");
    let pid = 0;
    for (let i = 0; i < 100 && !pid; i++) {
      try {
        pid = Number(await readFile(pidFile, "utf8"));
      } catch {
        await new Promise((r) => setTimeout(r, 10));
      }
    }
    expect(pid).toBeGreaterThan(0);
    process.emit("SIGINT");
    await connected;
    await new Promise((r) => setTimeout(r, 100));
    expect(() => process.kill(pid, 0)).toThrow();
    expect(disposedTask).toBe(false);
  });
  it("custom command stdin is pure JSON with one trailing newline, without relay credentials or lease metadata", async () => {
    const f = await fixture();
    const script = join(f.dir, "pure-json.cjs");
    await writeFile(
      script,
      `let text='';process.stdin.on('data',c=>text+=c);process.stdin.on('end',()=>{const task=JSON.parse(text);if(!text.endsWith('\\n')||text.endsWith('\\n\\n')||Object.keys(task).join(',')!=='input')process.exit(2);else console.log(JSON.stringify({result:task.input,dataset:[]}));});`,
    );
    const spawnPure: typeof spawn = ((_file: any, _args: any, opts: any) =>
      spawn(process.execPath, [script], opts)) as typeof spawn;
    const runtime = await prepareAgentAdapter(
      { adapter: "cmd", cmd: "provider-wrapper", workdir: f.workdir },
      { spawn: spawnPure },
    );
    try {
      expect(
        (
          await runAgentAdapter(
            task({ answer: "business-response" }),
            runtime,
            { spawn: spawnPure },
          )
        ).result,
      ).toEqual({ answer: "business-response" });
    } finally {
      await runtime.dispose();
    }
  });
  it("reaps inherited-pipe descendants after successful leader exit, drains its output, then accepts the next task", async () => {
    const f = await fixture();
    const script = join(f.dir, "exiting-leader.cjs");
    const pidFile = join(f.dir, "inheriting-pid");
    await writeFile(
      script,
      `const {spawn}=require('node:child_process');const fs=require('node:fs');let text='';process.stdin.on('data',chunk=>text+=chunk);process.stdin.on('end',()=>{const input=JSON.parse(text).input;if(input.spawn){const descendant=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'inherit'});fs.writeFileSync(input.pidFile,String(descendant.pid));}process.stdout.write(JSON.stringify({result:{answer:input.answer,body:'z'.repeat(100000)},dataset:[]})+'\\n',()=>process.exit(0));});`,
    );
    const runtime = await prepareAgentAdapter({
      adapter: "cmd",
      cmd: `${process.execPath} ${script}`,
      workdir: f.workdir,
    });
    try {
      const result = await runAgentAdapter(
        {
          ...task({ spawn: true, pidFile, answer: "completed" }),
          timeoutSec: 1,
        },
        runtime,
      );
      expect((result.result as any).answer).toBe("completed");
      expect((result.result as any).body).toHaveLength(100000);
      const { readFile } = await import("node:fs/promises");
      const pid = Number(await readFile(pidFile, "utf8"));
      for (let n = 0; n < 50; n++) {
        try {
          process.kill(pid, 0);
          await new Promise((r) => setTimeout(r, 10));
        } catch {
          break;
        }
      }
      expect(() => process.kill(pid, 0)).toThrow();
      const next = await runAgentAdapter(
        task({ answer: "next-task" }),
        runtime,
      );
      expect((next.result as any).answer).toBe("next-task");
    } finally {
      await runtime.dispose();
    }
  });
});
