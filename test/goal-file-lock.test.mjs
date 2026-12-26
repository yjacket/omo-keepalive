import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { createHarness } from "./harness.mjs";
import { installedEngine } from "./fixtures/senpi-engine.mjs";
import { startKeepalive } from "../extension/keepalive.mjs";
import { createSenpiGoalStore, GOAL_STORE_STOP_STATUS, IDLE_STATUS } from "../extension/core.mjs";
import { statePath } from "../extension/state.mjs";
import { loadLocks } from "../extension/bundled-goal-store.mjs";
import { lockGoalFile } from "../extension/goal-file-lock.mjs";

// The standalone omo binary: argv[1] is a virtual path, no senpi package on disk, no public goal API.
const BINARY_ARGV1 = "B:/~BUN/root/omo-windows-x64.exe";
const T0 = Date.UTC(2026, 9, 7, 3, 0, 0);
const GOAL = {
  id: "g1", threadId: "t1", objective: "work", status: "active", tokensUsed: 5, timeUsedSeconds: 3,
  consecutiveContinuations: 2, unattendedContinuations: 2, noProgressContinuations: 1,
  createdAt: 100, updatedAt: 200, lastStartedAt: 150, futureField: { keep: true },
};
const LOCK_OPTIONS = { realpath: false, stale: 10_000, update: 2_000, retries: 0 };

const lockDirOf = (file) => join(dirname(file), `.goal-lock-${createHash("sha256").update(basename(file)).digest("hex").slice(0, 40)}`);
const binaryStore = () => createSenpiGoalStore({ env: {}, argv1: BINARY_ARGV1 });
const engineLocks = () => loadLocks(join(installedEngine().root, "dist", "bundle", "index.js"));
const ownerRecord = (token = "a".repeat(32)) => JSON.stringify({ token, pid: 999999, processStartedAtMs: 1 });

function goalFile(contents = { version: 1, goal: GOAL }) {
  const root = mkdtempSync(join(tmpdir(), "keepalive-gfl-"));
  const file = join(root, "extensions", "goal", "t1.json");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(contents, null, 2)}\n`);
  return { root, file, ctx: { cwd: root, goalStoreFile: file }, onDisk: () => JSON.parse(readFileSync(file, "utf8")).goal, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("standalone binary: keepalive reads ctx.goalStoreFile and pauses/resumes it, keeping every other field, leaving no lock", async () => {
  const g = goalFile();
  try {
    const store = binaryStore();
    assert.deepEqual(await store.read(g.ctx), GOAL);
    const paused = await store.setStatus(g.ctx, "paused");
    assert.deepEqual(g.onDisk(), paused);
    assert.equal(paused.status, "paused");
    assert.equal(paused.lastStartedAt, undefined);
    assert.ok(paused.updatedAt > GOAL.updatedAt);
    assert.deepEqual([paused.consecutiveContinuations, paused.unattendedContinuations, paused.noProgressContinuations], [0, 0, 0]);
    assert.deepEqual([paused.tokensUsed, paused.timeUsedSeconds, paused.futureField, paused.objective], [5, 3, { keep: true }, "work"]);
    const active = await store.setStatus(g.ctx, "active");
    assert.equal(g.onDisk().status, "active");
    assert.equal(active.lastStartedAt, active.updatedAt);
    assert.deepEqual(readdirSync(dirname(g.file)), ["t1.json"]);
  } finally { g.cleanup(); }
});

test("standalone binary: keepalive waits while the engine holds the goal lock, and the engine waits for keepalive", async () => {
  const g = goalFile();
  const { lockWithLossHandling } = await engineLocks();
  try {
    const lockfilePath = lockDirOf(g.file);
    const engine = await lockWithLossHandling(g.file, { ...LOCK_OPTIONS, lockfilePath });
    const pausing = binaryStore().setStatus(g.ctx, "paused");
    const early = await Promise.race([pausing.then(() => "written", () => "failed"), delay(1500, "waiting")]);
    assert.equal(early, "waiting");
    // The engine's read-modify-write under its lock (accountGoalUsage), then release: keepalive must build on it.
    engine.assertHeld();
    writeFileSync(g.file, `${JSON.stringify({ version: 1, goal: { ...GOAL, tokensUsed: 6, updatedAt: 201 } }, null, 2)}\n`);
    await engine.release();
    await pausing;
    assert.deepEqual([g.onDisk().status, g.onDisk().tokensUsed], ["paused", 6]);

    const mine = await lockGoalFile(g.file, { lockfilePath, stale: 10_000, update: 2_000 });
    await assert.rejects(() => lockWithLossHandling(g.file, { ...LOCK_OPTIONS, lockfilePath }), { code: "ELOCKED" });
    await mine.release();
    await (await lockWithLossHandling(g.file, { ...LOCK_OPTIONS, lockfilePath })).release();
    assert.deepEqual(readdirSync(dirname(g.file)), ["t1.json"]);
  } finally { g.cleanup(); }
});

test("standalone binary: a lock the engine still holds after its 15 s wait stops the pause with no write, recorded in lastError", { timeout: 60_000 }, async () => {
  const h = createHarness({ sessionId: "t1", now: T0 });
  const { lockWithLossHandling } = await engineLocks();
  const file = join(h.tmpHome, "extensions", "goal", "t1.json");
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify({ version: 1, goal: GOAL }, null, 2)}\n`);
    const before = readFileSync(file);
    h.ctx.goalStoreFile = file;
    const core = startKeepalive(h.pi, h.deps({ goalStore: binaryStore() }));
    await h.fire("session_start", { type: "session_start", reason: "startup" });
    const engine = await lockWithLossHandling(file, { ...LOCK_OPTIONS, lockfilePath: lockDirOf(file) });
    const started = Date.now();
    assert.equal(await core.pauseActiveGoal(), null);
    assert.ok(Date.now() - started >= 15_000, "gave up only after the engine's wait budget");
    assert.deepEqual(readFileSync(file), before);
    assert.equal(core.state.pausedByKeepalive, null);
    assert.equal(core.state.lastError.where, "goal-pause");
    assert.match(core.state.lastError.message, /^senpi goal store fallback stopped, goal file left untouched: senpi goal store busy/);
    engine.assertHeld();
    await engine.release();
    assert.deepEqual(readdirSync(dirname(file)), ["t1.json"]);
  } finally { h.cleanup(); }
});

test("standalone binary: a fallback stop stays in state and the status across a successful usage query, and clears on the next goal write", async () => {
  const CLAUDE = { provider: "anthropic-subscription", api: "claude-sdk-oauth", id: "claude-fake" };
  const h = createHarness({ sessionId: "t1", model: CLAUDE, branch: [{ type: "message", message: { role: "assistant", api: "claude-sdk-oauth", content: [] } }], now: T0 });
  const file = join(h.tmpHome, "extensions", "goal", "t1.json");
  try {
    h.writeHomeJson(".omo/agent/auth.json", { "anthropic-subscription": { access: "not-a-real-token" } });
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify({ version: 1, goal: GOAL }, null, 2)}\n`);
    h.ctx.goalStoreFile = file;
    const readUsage = async () => ({ provider: "anthropic-subscription", account: "default", windows: [{ kind: "five_hour", utilization: 30, resetAt: T0 + 3600_000 }], overageEnabled: false, source: "endpoint" });
    const core = startKeepalive(h.pi, h.deps({ goalStore: binaryStore(), readUsage }));
    await h.fire("session_start", { type: "session_start", reason: "startup" });
    const lock = lockDirOf(file);
    writeFileSync(lock, "not a lock directory");
    assert.equal(await core.pauseActiveGoal(), null);
    const stop = core.state.goalStoreStop;
    assert.match(stop?.reason ?? "", /^senpi goal store fallback stopped, goal file left untouched: unrecognised goal lock .* \(not a directory\)$/);
    assert.equal(h.statusLines.get("omo-keepalive"), GOAL_STORE_STOP_STATUS);
    await core.poll({ force: true });
    assert.equal(core.state.lastError, null, "the usage query succeeded and cleared lastError");
    assert.deepEqual(core.state.goalStoreStop, stop);
    assert.deepEqual(JSON.parse(readFileSync(statePath(h.tmpHome, "t1"), "utf8")).goalStoreStop, stop);
    assert.equal(h.statusLines.get("omo-keepalive"), GOAL_STORE_STOP_STATUS);
    rmSync(lock);
    assert.equal(await core.pauseActiveGoal(), "g1");
    assert.equal(core.state.goalStoreStop, null);
    assert.equal(JSON.parse(readFileSync(statePath(h.tmpHome, "t1"), "utf8")).goalStoreStop, null);
    assert.equal(h.statusLines.get("omo-keepalive"), IDLE_STATUS);
    assert.equal(JSON.parse(readFileSync(file, "utf8")).goal.status, "paused");
  } finally { h.cleanup(); }
});

test("standalone binary: an unknown goal file version or shape stops the pause before any write", async () => {
  for (const contents of [{ version: 2, goal: GOAL }, { version: 1, goal: { ...GOAL, status: "sleeping" } }]) {
    const g = goalFile(contents);
    try {
      const before = readFileSync(g.file);
      await assert.rejects(() => binaryStore().setStatus(g.ctx, "paused"), /^Error: senpi goal store fallback stopped, goal file left untouched: (unsupported senpi goal store version|invalid senpi goal)$/);
      await assert.rejects(() => binaryStore().read(g.ctx), /fallback stopped/);
      assert.deepEqual(readFileSync(g.file), before);
      assert.deepEqual(readdirSync(dirname(g.file)), ["t1.json"]);
    } finally { g.cleanup(); }
  }
});

test("standalone binary: a lock that is not the engine's (file, non-empty dir, unknown owner token) stops at once, untouched, even when stale", async () => {
  const cases = {
    "not a directory": (lock) => writeFileSync(lock, "x"),
    "directory holds 1 entries": (lock) => { mkdirSync(lock); writeFileSync(join(lock, "pid"), "1"); },
    "owner token is not the engine's record": (lock) => { mkdirSync(lock); writeFileSync(`${lock}.owner`, "crashed-holder"); },
  };
  for (const [what, seed] of Object.entries(cases)) {
    const g = goalFile();
    try {
      const lock = lockDirOf(g.file);
      seed(lock);
      utimesSync(lock, 1, 1);
      const before = readFileSync(g.file);
      const listing = readdirSync(dirname(g.file)).sort();
      const started = Date.now();
      await assert.rejects(() => binaryStore().setStatus(g.ctx, "paused"), (error) => error.message.includes("fallback stopped") && error.message.includes(what));
      assert.ok(Date.now() - started < 5_000, `${what}: stops without waiting out the budget`);
      assert.deepEqual(readFileSync(g.file), before);
      assert.deepEqual(readdirSync(dirname(g.file)).sort(), listing);
    } finally { g.cleanup(); }
  }
});

test("standalone binary: a crashed engine holder's stale lock is taken over and nothing is left behind", async () => {
  const g = goalFile();
  try {
    const lock = lockDirOf(g.file);
    mkdirSync(lock);
    writeFileSync(`${lock}.owner`, ownerRecord());
    utimesSync(lock, 1, 1);
    await binaryStore().setStatus(g.ctx, "paused");
    assert.equal(g.onDisk().status, "paused");
    assert.deepEqual(readdirSync(dirname(g.file)), ["t1.json"]);
  } finally { g.cleanup(); }
});

test("goal-file-lock: release leaves a lock that changed hands to its new holder", async () => {
  const g = goalFile();
  try {
    const lockfilePath = lockDirOf(g.file);
    const mine = await lockGoalFile(g.file, { lockfilePath, stale: 10_000, update: 2_000 });
    assert.equal(JSON.parse(readFileSync(`${lockfilePath}.owner`, "utf8")).pid, process.pid);
    writeFileSync(`${lockfilePath}.owner`, ownerRecord("b".repeat(32)));
    await mine.release();
    assert.equal(mine.lost(), true);
    assert.throws(() => mine.assertHeld(), { code: "ELOCKLOST" });
    assert.equal(existsSync(lockfilePath), true);
    assert.equal(readFileSync(`${lockfilePath}.owner`, "utf8"), ownerRecord("b".repeat(32)));
  } finally { g.cleanup(); }
});

test("goal-file-lock: a lock still held when the process exits is removed", async () => {
  const g = goalFile();
  try {
    const lockfilePath = lockDirOf(g.file);
    const script = `import { lockGoalFile } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, "..", "extension", "goal-file-lock.mjs")).href)};
await lockGoalFile(${JSON.stringify(g.file)}, { lockfilePath: ${JSON.stringify(lockfilePath)} });
console.log("HELD");
process.exit(0);`;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    const code = await new Promise((resolve) => child.on("exit", resolve));
    assert.deepEqual([code, out.trim()], [0, "HELD"]);
    assert.deepEqual(readdirSync(dirname(g.file)), ["t1.json"]);
  } finally { g.cleanup(); }
});

test("an installed bundled engine keeps its own lock path: a broken bundle fails instead of falling back", async () => {
  const g = goalFile();
  try {
    const dist = join(g.root, "node_modules", "@code-yeongyu", "senpi", "dist");
    mkdirSync(join(dist, "bundle"), { recursive: true });
    writeFileSync(join(dist, "bundle", "index.js"), "export {};\n");
    writeFileSync(join(dist, "bundle", "runtime-manifest.json"), "{}\n");
    const before = readFileSync(g.file);
    const store = createSenpiGoalStore({ env: {}, argv1: join(dist, "bundle", "cli.js") });
    await assert.rejects(() => store.setStatus(g.ctx, "paused"), /^Error: senpi goal store unavailable: bundle does not import ExtensionRunner$/);
    assert.deepEqual(readFileSync(g.file), before);
  } finally { g.cleanup(); }
});
