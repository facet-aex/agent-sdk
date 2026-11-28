import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isValidFacetName, isValidSemver } from "./identifiers.js";

export type ActorEgressMode = "PUBLIC_HTTP" | "NONE";

export interface ActorManifestV2 {
  actorSpecification: 1;
  name: string;
  version: string;
  title: string;
  description?: string;
  dockerfile: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  resources?: {
    memoryMb?: number;
    timeoutSec?: number;
  };
  network?: {
    egress: ActorEgressMode;
  };
}

export interface ScaffoldActorOptions {
  name: string;
  title?: string;
}

export interface ActorScaffoldResult {
  dir: string;
  files: string[];
  manifest: ActorManifestV2;
}

export type ActorScaffoldErrorCode =
  | "ACTOR_MANIFEST_INVALID"
  | "ACTOR_SCAFFOLD_FAILED";

export class ActorScaffoldError extends Error {
  constructor(
    public readonly code: ActorScaffoldErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ActorScaffoldError";
  }
}

export const DEFAULT_ACTOR_DOCKERFILE = "./Dockerfile";
export const DEFAULT_ACTOR_MEMORY_MB = 512;
export const MIN_ACTOR_MEMORY_MB = 128;
export const MAX_ACTOR_MEMORY_MB = 1024;
export const DEFAULT_ACTOR_TIMEOUT_SEC = 120;
export const MIN_ACTOR_TIMEOUT_SEC = 10;
export const MAX_ACTOR_TIMEOUT_SEC = 300;
export const DEFAULT_ACTOR_EGRESS: ActorEgressMode = "PUBLIC_HTTP";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidManifest(message: string): never {
  throw new ActorScaffoldError("ACTOR_MANIFEST_INVALID", message);
}

function validateDockerfilePath(rawPath: unknown): string {
  if (rawPath === undefined) {
    return DEFAULT_ACTOR_DOCKERFILE;
  }
  if (typeof rawPath !== "string") {
    invalidManifest("'dockerfile' must be a string.");
  }
  const trimmed = rawPath.trim();
  if (!trimmed) {
    invalidManifest("'dockerfile' must be a non-empty relative path.");
  }
  if (trimmed.includes("\0")) {
    invalidManifest("'dockerfile' must not contain null bytes.");
  }
  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    /^[a-zA-Z]:/u.test(trimmed)
  ) {
    invalidManifest("'dockerfile' must be a relative path (no leading '/').");
  }
  const segments = trimmed.split(/[/\\]+/u);
  if (segments.includes("..") || trimmed.includes("..")) {
    invalidManifest("'dockerfile' must not contain '..' path traversal.");
  }
  return trimmed;
}

export function validateActorManifest(raw: unknown): ActorManifestV2 {
  if (!isPlainObject(raw)) {
    invalidManifest("Actor manifest must be a JSON object.");
  }

  if (raw.actorSpecification !== 1) {
    invalidManifest("'actorSpecification' must be 1.");
  }

  if (typeof raw.name !== "string" || !isValidFacetName(raw.name)) {
    invalidManifest(
      "'name' must be 4-32 lowercase hyphenated kebab-case characters.",
    );
  }

  if (typeof raw.version !== "string" || !isValidSemver(raw.version)) {
    invalidManifest("'version' must be a valid SemVer string (MAJOR.MINOR.PATCH).");
  }

  if (typeof raw.title !== "string" || raw.title.trim().length === 0) {
    invalidManifest("'title' must be a non-empty string.");
  }
  const title = raw.title.trim();

  let description: string | undefined;
  if (raw.description !== undefined) {
    if (typeof raw.description !== "string") {
      invalidManifest("'description' must be a string when provided.");
    }
    const trimmedDesc = raw.description.trim();
    if (trimmedDesc.length > 0) {
      description = trimmedDesc;
    }
  }

  const dockerfile = validateDockerfilePath(raw.dockerfile);

  if (!isPlainObject(raw.inputSchema) || raw.inputSchema.type !== "object") {
    invalidManifest("'inputSchema' must be an object schema with type: \"object\".");
  }

  let outputSchema: Record<string, unknown> | undefined;
  if (raw.outputSchema !== undefined) {
    if (!isPlainObject(raw.outputSchema)) {
      invalidManifest("'outputSchema' must be a JSON object when provided.");
    }
    outputSchema = raw.outputSchema;
  }

  let memoryMb = DEFAULT_ACTOR_MEMORY_MB;
  let timeoutSec = DEFAULT_ACTOR_TIMEOUT_SEC;
  if (raw.resources !== undefined) {
    if (!isPlainObject(raw.resources)) {
      invalidManifest("'resources' must be an object when provided.");
    }
    if (raw.resources.memoryMb !== undefined) {
      const m = raw.resources.memoryMb;
      if (
        typeof m !== "number" ||
        !Number.isInteger(m) ||
        m < MIN_ACTOR_MEMORY_MB ||
        m > MAX_ACTOR_MEMORY_MB
      ) {
        invalidManifest(
          `'resources.memoryMb' must be an integer between ${MIN_ACTOR_MEMORY_MB} and ${MAX_ACTOR_MEMORY_MB}.`,
        );
      }
      memoryMb = m;
    }
    if (raw.resources.timeoutSec !== undefined) {
      const t = raw.resources.timeoutSec;
      if (
        typeof t !== "number" ||
        !Number.isInteger(t) ||
        t < MIN_ACTOR_TIMEOUT_SEC ||
        t > MAX_ACTOR_TIMEOUT_SEC
      ) {
        invalidManifest(
          `'resources.timeoutSec' must be an integer between ${MIN_ACTOR_TIMEOUT_SEC} and ${MAX_ACTOR_TIMEOUT_SEC}.`,
        );
      }
      timeoutSec = t;
    }
  }

  let egress: ActorEgressMode = DEFAULT_ACTOR_EGRESS;
  if (raw.network !== undefined) {
    if (!isPlainObject(raw.network)) {
      invalidManifest("'network' must be an object when provided.");
    }
    if (raw.network.egress !== undefined) {
      if (
        raw.network.egress !== "PUBLIC_HTTP" &&
        raw.network.egress !== "NONE"
      ) {
        invalidManifest(
          "'network.egress' must be either \"PUBLIC_HTTP\" or \"NONE\".",
        );
      }
      egress = raw.network.egress;
    }
  }

  return {
    actorSpecification: 1,
    name: raw.name,
    version: raw.version,
    title,
    ...(description !== undefined ? { description } : {}),
    dockerfile,
    inputSchema: raw.inputSchema,
    ...(outputSchema !== undefined ? { outputSchema } : {}),
    resources: {
      memoryMb,
      timeoutSec,
    },
    network: {
      egress,
    },
  };
}

function titleFromKebabName(name: string): string {
  return name
    .split("-")
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function renderDockerfile(): string {
  return [
    "FROM node:22-alpine",
    "WORKDIR /app",
    "COPY package.json package-lock.json* ./",
    "RUN if [ -f package-lock.json ]; then npm ci --omit=dev; else npm install --omit=dev; fi",
    "COPY src ./src",
    "USER node",
    'CMD ["node", "src/main.mjs"]',
    "",
  ].join("\n");
}

function renderDockerignore(): string {
  return [
    "node_modules",
    ".git",
    ".facet",
    "npm-debug.log",
    ".DS_Store",
    "",
  ].join("\n");
}

function renderPackageJson(name: string): string {
  return (
    JSON.stringify(
      {
        name,
        version: "1.0.0",
        private: true,
        type: "module",
        scripts: {
          start: "node src/main.mjs",
        },
        engines: {
          node: ">=22.0.0",
        },
        dependencies: {
          cheerio: "^1.0.0",
          undici: "^7.0.0",
        },
      },
      null,
      2,
    ) + "\n"
  );
}

function renderMainMjs(): string {
  return [
    'import { mkdir, readFile, writeFile } from "node:fs/promises";',
    'import { dirname } from "node:path";',
    'import * as cheerio from "cheerio";',
    'import { EnvHttpProxyAgent, fetch, setGlobalDispatcher } from "undici";',
    "",
    "if (process.env.HTTPS_PROXY || process.env.HTTP_PROXY) {",
    "  setGlobalDispatcher(new EnvHttpProxyAgent());",
    "}",
    "",
    'const INPUT_PATH = process.env.FACET_INPUT_PATH ?? "/work/input.json";',
    'const DATASET_PATH = process.env.FACET_DATASET_PATH ?? "/output/dataset.jsonl";',
    'const RESULT_PATH = process.env.FACET_RESULT_PATH ?? "/output/result.json";',
    "",
    "async function main() {",
    '  const rawInput = await readFile(INPUT_PATH, "utf8");',
    "  const input = JSON.parse(rawInput);",
    '  const targetUrl = typeof input.url === "string" ? input.url.trim() : "";',
    "  if (!targetUrl) {",
    "    throw new Error(\"Input JSON must include a non-empty 'url' string.\");",
    "  }",
    "",
    "  const response = await fetch(targetUrl, {",
    "    headers: {",
    '      "user-agent": "FACET-Actor-Crawler/1.0",',
    '      accept: "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",',
    "    },",
    "  });",
    "  if (!response.ok) {",
    "    throw new Error(`Upstream HTTP ${response.status} for ${targetUrl}`);",
    "  }",
    "",
    "  const html = await response.text();",
    "  const $ = cheerio.load(html);",
    '  const title = $("title").first().text().trim();',
    '  const links = $("a[href]")',
    '    .map((_, el) => $(el).attr("href"))',
    "    .get()",
    '    .filter((href) => typeof href === "string" && href.length > 0)',
    "    .slice(0, 50);",
    "",
    "  const item = {",
    "    url: targetUrl,",
    "    title,",
    "    linkCount: links.length,",
    "    links,",
    "  };",
    "",
    "  await mkdir(dirname(DATASET_PATH), { recursive: true });",
    "  // Write JSON Lines to /output/dataset.jsonl (or write a single object to /output/result.json).",
    '  await writeFile(DATASET_PATH, `${JSON.stringify(item)}\\n`, "utf8");',
    "  await mkdir(dirname(RESULT_PATH), { recursive: true });",
    '  await writeFile(RESULT_PATH, `${JSON.stringify({ ok: true, count: 1, url: targetUrl }, null, 2)}\\n`, "utf8");',
    "}",
    "",
    "main().catch((error) => {",
    "  console.error(error instanceof Error ? error.message : String(error));",
    "  process.exitCode = 1;",
    "});",
    "",
  ].join("\n");
}

function renderReadme(manifest: ActorManifestV2): string {
  return [
    `# ${manifest.title}`,
    "",
    `Containerized FACET Actor (\`${manifest.name}@${manifest.version}\`) built for isolated execution with USDC settlement on Avalanche.`,
    "",
    "## Project Layout",
    "",
    "- `.facet/actor.json` — FACET Actor manifest (schema, resources, egress policy, and Dockerfile path)",
    "- `Dockerfile` — Non-root `node:22-alpine` container image",
    "- `src/main.mjs` — Crawler entrypoint reading `/work/input.json` and writing `/output/dataset.jsonl`",
    "- `package.json` — ESM dependencies (`undici` and `cheerio`)",
    "",
    "## Runtime Contract",
    "",
    "1. **Input:** Read JSON input from `/work/input.json` (mounted read-only at runtime).",
    "2. **Output:** Write one JSON object per line to `/output/dataset.jsonl` (up to 1,000 items / 10 MiB) or a single JSON payload to `/output/result.json`.",
    "3. **Outbound HTTP Proxy:** FACET runs containers on an isolated network with `HTTP_PROXY` / `HTTPS_PROXY` set to the safe egress proxy. Configure `undici`'s `EnvHttpProxyAgent` with `setGlobalDispatcher(new EnvHttpProxyAgent())` so all `fetch()` calls automatically honor the proxy.",
    "",
    "## Migrating an Existing Crawler to FACET",
    "",
    "If you already have a working Node.js, Python, or Go crawler in another repository:",
    "",
    "1. Add `.facet/actor.json` at the repository root (validate against `ActorManifestV2`: `actorSpecification: 1`, kebab-case `name`, SemVer `version`, `inputSchema` with `type: \"object\"`, `resources`, and `network.egress`).",
    "2. Ensure your `Dockerfile` runs as a non-root user and executes cleanly in a read-only root filesystem (`--read-only` with writable `/tmp` and `/output`).",
    "3. Update your entrypoint to read `/work/input.json` instead of CLI flags and write structured JSON items to `/output/dataset.jsonl` or `/output/result.json`.",
    "4. Respect `HTTP_PROXY` and `HTTPS_PROXY` environment variables in your HTTP client so public web requests route through FACET's SSRF-protected egress proxy.",
    "5. Push your repository to GitHub (public or private via the FACET GitHub App) and build/publish it in FACET Actor Studio.",
    "",
    "## Local Smoke Test",
    "",
    "```bash",
    "npm install",
    "mkdir -p /tmp/actor-work /tmp/actor-output",
    'echo \'{"url":"https://example.com"}\' > /tmp/actor-work/input.json',
    "FACET_INPUT_PATH=/tmp/actor-work/input.json \\",
    "  FACET_DATASET_PATH=/tmp/actor-output/dataset.jsonl \\",
    "  FACET_RESULT_PATH=/tmp/actor-output/result.json \\",
    "  node src/main.mjs",
    "```",
    "",
  ].join("\n");
}

export async function scaffoldActorProject(
  targetDir: string,
  options: ScaffoldActorOptions,
): Promise<ActorScaffoldResult> {
  const dir = resolve(targetDir);
  const title = options.title?.trim() || titleFromKebabName(options.name);

  const manifest = validateActorManifest({
    actorSpecification: 1,
    name: options.name,
    version: "1.0.0",
    title,
    description: "Containerized FACET web crawler Actor.",
    dockerfile: DEFAULT_ACTOR_DOCKERFILE,
    inputSchema: {
      type: "object",
      required: ["url"],
      properties: {
        url: {
          type: "string",
          format: "uri",
          description: "Target webpage URL to crawl.",
        },
      },
    },
    outputSchema: {
      type: "object",
      properties: {
        url: { type: "string" },
        title: { type: "string" },
        linkCount: { type: "integer" },
        links: { type: "array", items: { type: "string" } },
      },
    },
    resources: {
      memoryMb: DEFAULT_ACTOR_MEMORY_MB,
      timeoutSec: DEFAULT_ACTOR_TIMEOUT_SEC,
    },
    network: {
      egress: DEFAULT_ACTOR_EGRESS,
    },
  });

  await mkdir(join(dir, ".facet"), { recursive: true });
  await mkdir(join(dir, "src"), { recursive: true });

  const fileEntries: Array<[string, string]> = [
    [".facet/actor.json", `${JSON.stringify(manifest, null, 2)}\n`],
    ["Dockerfile", renderDockerfile()],
    [".dockerignore", renderDockerignore()],
    ["package.json", renderPackageJson(manifest.name)],
    ["src/main.mjs", renderMainMjs()],
    ["README.md", renderReadme(manifest)],
  ];

  await Promise.all(
    fileEntries.map(([relPath, content]) =>
      writeFile(join(dir, relPath), content, "utf8"),
    ),
  );

  return {
    dir,
    files: fileEntries.map(([relPath]) => relPath),
    manifest,
  };
}
