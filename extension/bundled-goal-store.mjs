import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

// In the bundled distribution the goal functions are private. Follow the runner's named
// imports to reuse its *same* mutation queue and owner-token/heartbeat-aware file lock.
// Never evaluate bundle source or try an unlocked write if the package layout changes.
function namedChunk(file, source, name) {
  for (const match of source.matchAll(/\bimport\s*\{([^{}]*)\}\s*from\s*["'](\.\/(?:chunks\/)?chunk-[\w-]+\.js)["']/g)) {
    if (match[1].split(",").some((spec) => spec.trim().split(/\s+/)[0] === name)) return join(dirname(file), match[2]);
  }
  throw new Error(`senpi goal store unavailable: bundle does not import ${name}`);
}

export async function loadLocks(entry) {
  const runner = namedChunk(entry, await readFile(entry, "utf8"), "ExtensionRunner");
  const source = await readFile(runner, "utf8");
  const load = (name) => import(pathToFileURL(namedChunk(runner, source, name)).href);
  const [{ lockWithLossHandling }, { serializeByKey }] = await Promise.all([load("lockWithLossHandling"), load("serializeByKey")]);
  return { lockWithLossHandling, serializeByKey };
}

async function read(file) {
  let text;
  try { text = await readFile(file, "utf8"); }
  catch (e) { if (e.code === "ENOENT") return null; throw e; }
  const { version, goal } = JSON.parse(text);
  if (version !== 1) throw new Error("unsupported senpi goal store version");
  const uint = (n) => Number.isSafeInteger(n) && n >= 0;
  if (goal !== null && !(typeof goal?.id === "string" && typeof goal.threadId === "string" && typeof goal.objective === "string" &&
      ["active", "paused", "blocked", "complete"].includes(goal.status) &&
      ["tokensUsed", "timeUsedSeconds", "createdAt", "updatedAt"].every((k) => uint(goal[k])) &&
      ["lastStartedAt", "completedAt", "tokenBudget"].every((k) => goal[k] === undefined || uint(goal[k])) &&
      (goal.status === "blocked" ? typeof goal.blockedReason === "string" && goal.blockedReason.trim() && uint(goal.blockedAt)
        : goal.blockedReason === undefined && goal.blockedAt === undefined))) throw new Error("invalid senpi goal");
  return goal;
}

async function acquire(file, lock) {
  const digest = createHash("sha256").update(basename(file)).digest("hex").slice(0, 40);
  const lockfilePath = join(dirname(file), `.goal-lock-${digest}`);
  await mkdir(dirname(file), { recursive: true });
  const deadline = Date.now() + 15_000;
  for (let backoff = 100; ; backoff = Math.min(1000, backoff * 2)) {
    try { return await lock(file, { lockfilePath, realpath: false, stale: 10_000, update: 2_000, retries: 0 }); }
    catch (error) {
      const remaining = deadline - Date.now();
      if (error.code !== "ELOCKED" || remaining <= 0) throw error;
      await delay(Math.min(backoff, remaining));
    }
  }
}

// Only the two user status updates used by keepalive; leave objective, usage and unknown fields intact.
function withStatus(goal, status) {
  if (!goal) throw new Error("cannot update goal: no goal exists");
  if (!(status === "active" || (status === "paused" && ["active", "paused"].includes(goal.status)))) {
    throw new Error(`illegal goal transition: ${goal.status} -> ${status}`);
  }
  const now = Math.trunc(Date.now() / 1000);
  const next = { ...goal, status, updatedAt: Math.max(now, goal.updatedAt + 1) };
  delete next.blockedAt;
  delete next.blockedReason;
  delete next.completedAt;
  if (status === "paused") delete next.lastStartedAt;
  else next.lastStartedAt = goal.status === "active" ? (goal.lastStartedAt ?? now) : next.updatedAt;
  if (status !== goal.status || status === "active") {
    next.consecutiveContinuations = next.unattendedContinuations = next.noProgressContinuations = 0;
    delete next.lastContinuationSignature;
    delete next.continuationStoppedAt;
    delete next.continuationStoppedDetail;
  }
  return next;
}

// The goal file read/write shared by the bundled-engine path (the engine's own lock, imported from its chunks) and the
// standalone-binary path (goal-file-lock.mjs, the same protocol re-implemented): loadLocks() gives
// { lockWithLossHandling, serializeByKey }.
export function goalFileStore(loadLocks) {
  let locks;
  const fileOf = (ctx) => {
    const file = ctx.goalStoreFile;
    if (!file || !isAbsolute(file)) throw new Error("senpi goal store unavailable: missing ctx.goalStoreFile");
    return file;
  };
  return {
    read: (ctx) => read(fileOf(ctx)),
    async setStatus(ctx, status) {
      const file = fileOf(ctx);
      const { serializeByKey, lockWithLossHandling } = await (locks ??= loadLocks());
      return serializeByKey(file, async () => {
        const held = await acquire(file, lockWithLossHandling);
        try {
          const goal = withStatus(await read(file), status);
          const tmp = join(dirname(file), `.goal-${randomUUID()}.tmp`);
          try {
            held.assertHeld();
            await writeFile(tmp, `${JSON.stringify({ version: 1, goal }, null, 2)}\n`, { mode: 0o600 });
            held.assertHeld();
            await rename(tmp, file);
          } catch (e) { await rm(tmp, { force: true }); throw e; }
          return goal;
        } finally { await held.release().catch(() => {}); }
      });
    },
  };
}

export const bundledGoalStore = (entry) => goalFileStore(() => loadLocks(entry));
