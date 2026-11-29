import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  scaffoldActorProject,
  validateActorManifest,
} from "../src/actor-scaffold.js";
import { runCli } from "../src/cli.js";
import { formatCliHelpText } from "../src/cli-format.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

const FORBIDDEN_TERMS_RE = /\b(fuji|apify|rapidapi|fusd)\b|\/faucet/iu;

describe("validateActorManifest", () => {
  it("accepts a complete valid manifest and preserves explicit fields", () => {
    const manifest = validateActorManifest({
      actorSpecification: 1,
      name: "vn-news-crawler",
      version: "1.2.3",
      title: "VN News Crawler",
      description: "Crawls public tech news headlines.",
      dockerfile: "./Dockerfile",
      inputSchema: {
        type: "object",
        required: ["url"],
        properties: {
          url: { type: "string" },
        },
      },
      outputSchema: {
        type: "object",
        properties: {
          title: { type: "string" },
        },
      },
      resources: {
        memoryMb: 512,
        timeoutSec: 120,
      },
      network: {
        egress: "PUBLIC_HTTP",
      },
    });

    expect(manifest).toEqual({
      actorSpecification: 1,
      name: "vn-news-crawler",
      version: "1.2.3",
      title: "VN News Crawler",
      description: "Crawls public tech news headlines.",
      dockerfile: "./Dockerfile",
      inputSchema: {
        type: "object",
        required: ["url"],
        properties: {
          url: { type: "string" },
        },
      },
      outputSchema: {
        type: "object",
        properties: {
          title: { type: "string" },
        },
      },
      resources: {
        memoryMb: 512,
        timeoutSec: 120,
      },
      network: {
        egress: "PUBLIC_HTTP",
      },
    });
  });

  it("fills default dockerfile, resources, and network when omitted", () => {
    const manifest = validateActorManifest({
      actorSpecification: 1,
      name: "my-crawler",
      version: "0.1.0",
      title: "My Crawler",
      inputSchema: {
        type: "object",
        properties: {},
      },
    });

    expect(manifest.dockerfile).toBe("./Dockerfile");
    expect(manifest.resources).toEqual({ memoryMb: 512, timeoutSec: 120 });
    expect(manifest.network).toEqual({ egress: "PUBLIC_HTTP" });
  });

  it("accepts boundary resource limits and NONE egress", () => {
    const minManifest = validateActorManifest({
      actorSpecification: 1,
      name: "min-crawler",
      version: "1.0.0",
      title: "Min Crawler",
      dockerfile: "docker/Dockerfile.prod",
      inputSchema: { type: "object" },
      resources: { memoryMb: 128, timeoutSec: 10 },
      network: { egress: "NONE" },
    });
    expect(minManifest.resources).toEqual({ memoryMb: 128, timeoutSec: 10 });
    expect(minManifest.network).toEqual({ egress: "NONE" });

    const maxManifest = validateActorManifest({
      actorSpecification: 1,
      name: "max-crawler",
      version: "2.0.0",
      title: "Max Crawler",
      inputSchema: { type: "object" },
      resources: { memoryMb: 1024, timeoutSec: 300 },
    });
    expect(maxManifest.resources).toEqual({ memoryMb: 1024, timeoutSec: 300 });
  });

  it.each([
    [
      "dockerfile path traversal",
      { dockerfile: "../Dockerfile" },
    ],
    [
      "dockerfile absolute path",
      { dockerfile: "/etc/passwd" },
    ],
    [
      "dockerfile null byte",
      { dockerfile: "./Dockerfile\0" },
    ],
    [
      "memoryMb above max (2048)",
      { resources: { memoryMb: 2048, timeoutSec: 120 } },
    ],
    [
      "memoryMb below min (64)",
      { resources: { memoryMb: 64, timeoutSec: 120 } },
    ],
    [
      "non-integer memoryMb",
      { resources: { memoryMb: 256.5, timeoutSec: 120 } },
    ],
    [
      "timeoutSec above max (600)",
      { resources: { memoryMb: 512, timeoutSec: 600 } },
    ],
    [
      "timeoutSec below min (5)",
      { resources: { memoryMb: 512, timeoutSec: 5 } },
    ],
    [
      "invalid actor name (uppercase/underscore)",
      { name: "My_Crawler" },
    ],
    [
      "invalid actor name (too short)",
      { name: "abc" },
    ],
    [
      "invalid SemVer",
      { version: "1.0" },
    ],
    [
      "missing inputSchema.type === 'object'",
      { inputSchema: { type: "string" } },
    ],
    [
      "wrong actorSpecification",
      { actorSpecification: 2 },
    ],
    [
      "invalid network egress",
      { network: { egress: "INTERNAL" } },
    ],
    [
      "empty title",
      { title: "   " },
    ],
  ])("rejects %s", (_label, patch) => {
    const base = {
      actorSpecification: 1,
      name: "valid-crawler",
      version: "1.0.0",
      title: "Valid Crawler",
      dockerfile: "./Dockerfile",
      inputSchema: { type: "object", properties: {} },
    };
    expect(() => validateActorManifest({ ...base, ...patch })).toThrow();
  });
});

describe("scaffoldActorProject & facet actor init CLI", () => {
  it("scaffolds all required files with safe proxy-aware template and clean copy", async () => {
    const dir = await mkdtemp(join(tmpdir(), "facet-actor-scaffold-"));
    tempDirs.push(dir);

    const result = await scaffoldActorProject(dir, {
      name: "news-crawler",
      title: "News Crawler",
    });

    expect(result.dir).toBe(dir);
    expect(result.manifest.name).toBe("news-crawler");
    expect(result.manifest.title).toBe("News Crawler");
    expect(result.files).toEqual(
      expect.arrayContaining([
        ".facet/actor.json",
        "Dockerfile",
        ".dockerignore",
        "package.json",
        "src/main.mjs",
        "README.md",
      ]),
    );

    const actorJson = JSON.parse(
      await readFile(join(dir, ".facet/actor.json"), "utf8"),
    ) as unknown;
    expect(validateActorManifest(actorJson)).toEqual(result.manifest);

    const dockerfile = await readFile(join(dir, "Dockerfile"), "utf8");
    expect(dockerfile).toContain("FROM node:22-alpine");
    expect(dockerfile).toContain("USER node");
    expect(dockerfile).toContain("npm ci --omit=dev");
    expect(dockerfile).toContain("npm install --omit=dev");
    expect(dockerfile).toContain('CMD ["node", "src/main.mjs"]');

    const dockerignore = await readFile(join(dir, ".dockerignore"), "utf8");
    expect(dockerignore).toContain("node_modules");

    const pkgJson = JSON.parse(
      await readFile(join(dir, "package.json"), "utf8"),
    ) as {
      type: string;
      dependencies: Record<string, string>;
    };
    expect(pkgJson.type).toBe("module");
    expect(pkgJson.dependencies).toHaveProperty("undici");
    expect(pkgJson.dependencies).toHaveProperty("cheerio");

    const mainMjs = await readFile(join(dir, "src/main.mjs"), "utf8");
    expect(mainMjs).toContain("EnvHttpProxyAgent");
    expect(mainMjs).toContain("setGlobalDispatcher");
    expect(mainMjs).toContain('from "undici"');
    expect(mainMjs).toContain("cheerio");
    expect(mainMjs).toContain("HTTPS_PROXY");
    expect(mainMjs).toContain("HTTP_PROXY");
    expect(mainMjs).toContain("/work/input.json");
    expect(
      mainMjs.includes("/output/dataset.jsonl") ||
        mainMjs.includes("/output/result.json"),
    ).toBe(true);

    const readme = await readFile(join(dir, "README.md"), "utf8");
    expect(readme.toLowerCase()).toContain("migrat");
    expect(readme).toContain(".facet/actor.json");
    expect(readme).toContain("/work/input.json");

    for (const content of [
      JSON.stringify(actorJson),
      dockerfile,
      dockerignore,
      JSON.stringify(pkgJson),
      mainMjs,
      readme,
    ]) {
      expect(content).not.toMatch(FORBIDDEN_TERMS_RE);
    }
  });

  it("supports `facet actor init [dir] --name <kebab> --json` and human output via runCli", async () => {
    const jsonDir = await mkdtemp(join(tmpdir(), "facet-cli-actor-json-"));
    tempDirs.push(jsonDir);

    const jsonOut: string[] = [];
    const jsonErr: string[] = [];
    const code = await runCli(
      ["actor", "init", jsonDir, "--name", "my-crawler", "--json"],
      {
        stdout: (line) => jsonOut.push(line),
        stderr: (line) => jsonErr.push(line),
      },
    );

    expect(code).toBe(0);
    expect(jsonErr).toEqual([]);
    const parsed = JSON.parse(jsonOut[0]!) as {
      dir: string;
      files: string[];
      manifest: { name: string };
    };
    expect(parsed.dir).toBe(jsonDir);
    expect(parsed.manifest.name).toBe("my-crawler");
    expect(parsed.files).toEqual(
      expect.arrayContaining([
        ".facet/actor.json",
        "Dockerfile",
        ".dockerignore",
        "package.json",
        "src/main.mjs",
        "README.md",
      ]),
    );

    const textDir = await mkdtemp(join(tmpdir(), "facet-cli-actor-text-"));
    tempDirs.push(textDir);
    const textOut: string[] = [];
    const textCode = await runCli(
      [
        "actor",
        "init",
        textDir,
        "--name",
        "price-scraper",
        "--title",
        "Price Scraper",
      ],
      {
        stdout: (line) => textOut.push(line),
        stderr: (line) => {
          throw new Error(`Unexpected stderr: ${line}`);
        },
      },
    );

    expect(textCode).toBe(0);
    expect(textOut[0]).toContain("price-scraper");
    expect(textOut[0]).toContain(".facet/actor.json");
    expect(textOut[0]).not.toMatch(FORBIDDEN_TERMS_RE);

    const helpText = formatCliHelpText();
    expect(helpText).toContain("actor init");
    expect(helpText).not.toMatch(FORBIDDEN_TERMS_RE);

    const badErr: string[] = [];
    const badCode = await runCli(["actor", "unknown"], {
      stdout: () => {},
      stderr: (line) => badErr.push(line),
    });
    expect(badCode).toBe(1);
    expect(badErr.join("\n")).toContain("Usage: facet actor init");
  });
});
