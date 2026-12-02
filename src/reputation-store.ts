import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  unlink,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Hex } from "viem";

export interface FeedbackJournalEntry {
  runId: string;
  origin: string;
  fingerprint: string;
  raw: Hex;
  txHash: Hex;
  confirmed?: boolean;
}
interface Journal {
  version: 1;
  active?: string;
  entries: Record<string, FeedbackJournalEntry>;
}
export const feedbackStorageKey = (value: string) =>
  createHash("sha256").update(value).digest("hex");
export function defaultFeedbackJournalDir(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return join(
    env.FACET_CONFIG_DIR ?? join(homedir(), ".config", "facet"),
    "feedback",
  );
}
/** Feedback-only wallet lock. Never age-steal a lock: a live signer may be waiting on RPC. */
export async function withFeedbackJournal<T>(
  dir: string,
  key: string,
  fn: (journal: Journal, save: () => Promise<void>) => Promise<T>,
): Promise<T> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (!(await lstat(dir)).isDirectory())
    throw new Error(
      "Feedback journal path must be a private directory, not a symlink.",
    );
  await chmod(dir, 0o700);
  const path = join(dir, `${key}.json`),
    lockPath = `${path}.lock`;
  let lock;
  try {
    lock = await open(
      lockPath,
      constants.O_CREAT |
        constants.O_EXCL |
        constants.O_WRONLY |
        constants.O_NOFOLLOW,
      0o600,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      throw new Error(
        "Feedback wallet is locked. Reconcile the existing feedback process first; after a crash, verify its process has ended before removing its .lock file.",
      );
    throw error;
  }
  const token = randomUUID();
  try {
    await lock.writeFile(JSON.stringify({ pid: process.pid, token }));
    await lock.sync();
    let journal: Journal;
    try {
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const info = await file.stat();
        if (info.size > 4_000_000 || (info.mode & 0o077) !== 0)
          throw new Error("Feedback journal must be private and at most 4MB.");
        journal = JSON.parse(await file.readFile("utf8")) as Journal;
        if (
          journal.version !== 1 ||
          !journal.entries ||
          typeof journal.entries !== "object" ||
          Array.isArray(journal.entries)
        )
          throw new Error(
            "Invalid feedback journal; restore the existing journal before retrying.",
          );
      } finally {
        await file.close();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        journal = { version: 1, entries: {} };
      else throw error;
    }
    const save = async () => {
      if (Object.keys(journal.entries).length > 1000)
        throw new Error(
          "Feedback journal is full (1000 runs). Archive it safely before submitting more feedback.",
        );
      const tmp = `${path}.${randomUUID()}.tmp`;
      const file = await open(
        tmp,
        constants.O_CREAT |
          constants.O_EXCL |
          constants.O_WRONLY |
          constants.O_NOFOLLOW,
        0o600,
      );
      try {
        await file.writeFile(JSON.stringify(journal));
        await file.sync();
      } finally {
        await file.close();
      }
      try {
        await rename(tmp, path);
        const directory = await open(dir, constants.O_RDONLY);
        try {
          await directory.sync();
        } finally {
          await directory.close();
        }
      } finally {
        await unlink(tmp).catch(() => {});
      }
    };
    return await fn(journal, save);
  } finally {
    await lock.close();
    // Only remove the lock we own, including after an RPC failure.
    try {
      if (JSON.parse(await readFile(lockPath, "utf8")).token === token)
        await unlink(lockPath);
    } catch {
      /* Conservative: retain unrecognised lock. */
    }
  }
}
