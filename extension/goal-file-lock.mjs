import { randomBytes } from "node:crypto";
import { readFileSync, rmdirSync, unlinkSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, rmdir, stat, unlink, utimes, writeFile } from "node:fs/promises";

// The engine's goal-file lock, re-implemented for engines that bundle it privately (the standalone omo binary has
// no chunk files to import). senpi 2026.12.25-2 locks every goal mutation with withGoalFileLock
// (core/extensions/builtin/goal/goal-file-lock.ts) = lockWithLossHandling (core/file-lock.ts) over proper-lockfile
// 4.1.2 (lib/lockfile.js). This module follows that protocol step for step so either side waits for the other:
// - lock = mkdir(lockfilePath); the directory's mtime is the holder's heartbeat, set right after mkdir
//   (mtime-precision.js probe) and refreshed every `update` ms while it still carries the mtime this holder set.
// - EEXIST: a directory older than `stale` ms is stale. It is taken over once: its owner token goes first, then the
//   directory, then one more mkdir. A fresh directory answers ELOCKED; the caller owns the bounded wait.
// - Right after mkdir the holder writes `<lockfilePath>.owner` (lock-owner.ts lockOwnerRecord). Release removes the
//   directory only while that token is still its own; a missing or foreign token means the lock was reclaimed, so it
//   is left to its new holder and the lock counts as lost. A refresh that finds another mtime or no directory also
//   loses it. assertHeld() throws once lost, so no write follows a takeover.
// - Locks still held when the process exits are removed synchronously, owner-checked the same way.
// Anything else at the lock path (a file, a non-empty directory, an owner token that is not the engine's record) is
// not this protocol: the caller stops with EGOALLOCKFORMAT instead of waiting, taking it over or writing the goal.

const held = new Set();
let exitHook = false;

const lockedError = (file) => Object.assign(new Error(`senpi goal store busy: ${file} is locked by another writer`), { code: "ELOCKED", file });
const unknownLock = (dir, what) => Object.assign(
  new Error(`unrecognised goal lock ${dir} (${what})`),
  { code: "EGOALLOCKFORMAT" },
);

const isOwnerRecord = (raw) => {
  try {
    const o = JSON.parse(raw);
    return typeof o === "object" && o !== null && /^[0-9a-f]{32}$/.test(o.token) &&
      Number.isSafeInteger(o.pid) && o.pid > 0 && Number.isFinite(o.processStartedAtMs);
  } catch { return false; }
};

// The lock the engine leaves: an empty directory plus, once its holder got that far, its owner record beside it.
async function assertKnownLock(dir) {
  let info;
  try { info = await lstat(dir); }
  catch (error) { if (error.code === "ENOENT") return; throw error; }
  if (!info.isDirectory()) throw unknownLock(dir, "not a directory");
  let entries;
  try { entries = await readdir(dir); }
  catch (error) { if (error.code === "ENOENT") return; throw error; }
  if (entries.length > 0) throw unknownLock(dir, `directory holds ${entries.length} entries`);
  let raw;
  try { raw = await readFile(`${dir}.owner`, "utf8"); }
  catch (error) { if (error.code === "ENOENT") return; throw error; }
  if (!isOwnerRecord(raw)) throw unknownLock(`${dir}.owner`, "owner token is not the engine's record");
}

function ownerRecord() {
  return JSON.stringify({
    token: randomBytes(16).toString("hex"),
    pid: process.pid,
    processStartedAtMs: Math.floor((Date.now() - process.uptime() * 1000) / 1000) * 1000,
  });
}

// "foreign" for a missing token or someone else's; any other read error keeps the plain removal (file-lock.ts verdict).
const verdict = (token, current, readError) =>
  readError?.code === "ENOENT" || (readError === null && current !== token) ? "foreign" : "own";

async function removeStale(dir) {
  await unlink(`${dir}.owner`).catch(() => {});
  await rmdir(dir).catch((error) => { if (error.code !== "ENOENT") throw error; });
}

async function mkdirLock(file, dir, stale) {
  try { await mkdir(dir); return; }
  catch (error) { if (error.code !== "EEXIST") throw error; }
  await assertKnownLock(dir);
  if (stale > 0) {
    let info;
    try { info = await stat(dir); }
    catch (error) {
      if (error.code !== "ENOENT") throw error;
      return mkdirLock(file, dir, 0);
    }
    if (info.mtime.getTime() < Date.now() - stale) {
      await removeStale(dir);
      return mkdirLock(file, dir, 0);
    }
  }
  throw lockedError(file);
}

function installExitHook() {
  if (exitHook) return;
  exitHook = true;
  process.on("exit", () => {
    for (const lock of held) {
      let current, readError = null;
      try { current = readFileSync(`${lock.dir}.owner`, "utf8"); } catch (error) { readError = error; }
      if (lock.token !== undefined && verdict(lock.token, current, readError) === "foreign") continue;
      try { unlinkSync(`${lock.dir}.owner`); } catch {}
      try { rmdirSync(lock.dir); } catch {}
    }
  });
}

// Same call shape as the engine's lockWithLossHandling(path, { lockfilePath, stale, update }).
export async function lockGoalFile(file, { lockfilePath, stale = 10_000, update = 2_000 }) {
  stale = Math.max(stale, 2000);
  update = Math.max(Math.min(update, stale / 2), 1000);
  const dir = lockfilePath;
  await mkdirLock(file, dir, stale);
  let mtime = new Date(Math.ceil(Date.now() / 1000) * 1000 + 5);
  let precision;
  try {
    await utimes(dir, mtime, mtime);
    mtime = (await stat(dir)).mtime;
    precision = mtime.getTime() % 1000 === 0 ? "s" : "ms";
  } catch (error) {
    await rmdir(dir).catch(() => {});
    throw error;
  }
  const lock = { dir, token: undefined, released: false, lost: null, timer: null, lastUpdate: Date.now() };
  const lose = (error) => {
    if (lock.released || lock.lost) return;
    lock.lost = Object.assign(error, { code: "ECOMPROMISED" });
    clearTimeout(lock.timer);
    held.delete(lock);
  };
  const refresh = (delay) => {
    lock.timer = setTimeout(async () => {
      if (lock.released || lock.lost) return;
      const overThreshold = () => lock.lastUpdate + stale < Date.now();
      let info;
      try { info = await stat(dir); }
      catch (error) {
        if (error.code === "ENOENT" || overThreshold()) return lose(error);
        return refresh(1000);
      }
      if (info.mtime.getTime() !== mtime.getTime()) return lose(new Error("Unable to update lock within the stale threshold"));
      let next = Date.now();
      if (precision === "s") next = Math.ceil(next / 1000) * 1000;
      const nextMtime = new Date(next);
      try { await utimes(dir, nextMtime, nextMtime); }
      catch (error) {
        if (lock.released) return;
        if (error.code === "ENOENT" || overThreshold()) return lose(error);
        return refresh(1000);
      }
      if (lock.released) return;
      mtime = nextMtime;
      lock.lastUpdate = Date.now();
      refresh(update);
    }, delay);
    lock.timer.unref?.();
  };
  held.add(lock);
  installExitHook();
  refresh(update);
  try {
    const token = ownerRecord();
    await writeFile(`${dir}.owner`, token, { mode: 0o600 });
    lock.token = token;
  } catch {}
  return {
    async release() {
      if (lock.released) return;
      lock.released = true;
      clearTimeout(lock.timer);
      held.delete(lock);
      if (lock.lost) return;
      if (lock.token !== undefined) {
        let current, readError = null;
        try { current = await readFile(`${dir}.owner`, "utf8"); } catch (error) { readError = error; }
        if (verdict(lock.token, current, readError) === "foreign") {
          lock.lost = Object.assign(new Error("file lock was taken over by another holder before release"), { code: "ECOMPROMISED" });
          return;
        }
      }
      await unlink(`${dir}.owner`).catch(() => {});
      await rmdir(dir).catch((error) => { if (error.code !== "ENOENT") throw error; });
    },
    lost: () => lock.lost !== null,
    assertHeld() {
      if (lock.lost) throw Object.assign(new Error(`goal lock on ${file} was lost before the write committed; the write was skipped`), { code: "ELOCKLOST", cause: lock.lost });
    },
  };
}

// In-process promise tail per goal file (the engine's serializeByKey), so this process has one acquisition in flight.
const tails = new Map();
export function serializeByKey(key, task) {
  const run = (tails.get(key) ?? Promise.resolve()).then(task);
  const tail = run.then(() => {}, () => {});
  tails.set(key, tail);
  tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
  return run;
}
