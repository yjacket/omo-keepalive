import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SettingsScreen } from "../extension/settings/screen.mjs";
import {
  completions, loadSnapshot, saveChanges, settingRows, setByText,
  stagedFrom, textListing,
} from "../extension/settings/index.mjs";

const theme = { fg: (_color, text) => text, bold: (text) => text };

function withHomes(run) {
  const homeDir = mkdtempSync(join(tmpdir(), "keepalive-settings-"));
  const keepwarmHome = join(homeDir, "keepwarm");
  try {
    run({
      homeDir,
      keepwarmHome,
      env: { ...process.env, OMO_KEEPALIVE_CONFIG: undefined, OMO_KEEPWARM_HOME: keepwarmHome },
    });
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
}

function snapshot(options, snapshots = []) {
  return loadSnapshot({ ...options, snapshots, now: () => 1_800_000_000_000 });
}

function rowsById(rows) {
  return new Map(rows.map((row) => [row.id, row]));
}

test("empty homes produce a readable snapshot and four rows in group order", () => withHomes((options) => {
  const snap = snapshot(options, [{ windows: [
    { kind: "five_hour", utilization: 95 }, { kind: "five_hour", utilization: 80 },
    { kind: "seven_day", used_percent: 51 },
  ] }]);
  const rows = settingRows(snap);
  assert.equal(snap.keepaliveReadable, true);
  assert.deepEqual(snap.usage, { five_hour: 95, seven_day: 51 });
  assert.equal(rows.length, 4);
  assert.deepEqual([...new Set(rows.map((row) => row.group))], ["한도"]);
  assert.equal(rows[0].format(90, snap), "90%  (지금 95%)");
}));

test("save reports only the changed file names", () => withHomes((options) => {
  const snap = snapshot(options);
  const row = settingRows(snap).find(({ id }) => id === "threshold.5h");
  const staged = stagedFrom(settingRows(snap), snap);
  staged.set(row.id, 95);
  assert.deepEqual(saveChanges(options, snap, [{ id: row.id, value: 95 }], staged).files, ["keepalive"]);

  const failed = saveChanges(options, { ...snap, keepaliveReadable: false }, [{ id: row.id, value: 96 }], staged);
  assert.deepEqual(failed.files, []);
}));

test("unreadable keepalive config refuses save and leaves both files untouched", () => withHomes((options) => {
  const snap = snapshot(options);
  mkdirSync(join(options.homeDir, ".omo", "keepalive"), { recursive: true });
  writeFileSync(snap.keepalivePath, "{ broken");
  const unreadableSnap = snapshot(options);
  const before = readFileSync(snap.keepalivePath, "utf8");
  const result = saveChanges(options, unreadableSnap, [{ id: "threshold.5h", value: 95 }], new Map());
  assert.equal(result.error, `keepalive 설정 파일을 읽지 못해 저장하지 않았습니다: ${unreadableSnap.keepalivePath}`);
  assert.deepEqual(result.files, []);
  assert.equal(readFileSync(snap.keepalivePath, "utf8"), before);
}));

test("text settings parse values, reject invalid values", () => withHomes((options) => {
  let snap = snapshot(options);
  let result = setByText(options, snap, ["threshold", "5h", "95"]);
  assert.equal(result.ok, true);
  assert.equal(JSON.parse(readFileSync(snap.keepalivePath, "utf8")).thresholds.fiveHour, 95);
  result = setByText(options, snap, ["threshold", "5h", "0"]);
  assert.equal(result.ok, false);
  assert.match(result.message, /5시간 임계치에 쓸 수 없는 값입니다: 0/);

  snap = snapshot(options);
  result = setByText(options, snap, ["wait", "claude", "3h"]);
  assert.equal(result.ok, true);
  assert.equal(JSON.parse(readFileSync(snap.keepalivePath, "utf8")).waitLimitMs["anthropic-subscription"], 10800000);

}));

test("listing and completions expose paths, values, and empty matches", () => withHomes((options) => {
  const snap = snapshot(options);
  const listing = textListing(snap);
  assert.match(listing, /threshold 5h/);
  assert.match(listing, /5시간 임계치/);
  assert.ok(completions("set th", snap).some((item) => item.value === "set threshold"));
  assert.ok(completions("set threshold ", snap).some((item) => item.value === "set threshold 5h"));
  assert.ok(completions("set threshold 5h ", snap).some((item) => item.value === "set threshold 5h 95"));
  assert.equal(completions("zz", snap), null);
}));
