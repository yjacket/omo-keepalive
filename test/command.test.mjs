import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startKeepalive } from "../extension/keepalive.mjs";
import { createHarness } from "./harness.mjs";

async function setup(t, { idle = true } = {}) {
  const homeDir = mkdtempSync(join(tmpdir(), "keepalive-command-"));
  const h = createHarness({
    sessionId: "command-test", homeDir, idle, now: 1_700_000_000_000,
    model: { api: "claude-sdk-oauth", provider: "anthropic-subscription", id: "claude-sonnet" },
    goal: { id: "goal-1", status: "active" },
    env: { OMO_KEEPALIVE_FAKE_USAGE_FILE: join(homeDir, "usage.json") },
  });
  h.writeHomeJson("usage.json", {
    "anthropic-subscription": {
      five_hour: { utilization: 95, resetAt: 1_700_000_060_000 },
      seven_day: { utilization: 10, resetAt: 1_700_000_120_000 },
    },
  });
  h.writeHomeJson(".omo/agent/auth.json", { "anthropic-subscription": { access: "fixture" } });
  h.installFakeGoalExtension();
  const core = startKeepalive(h.pi, h.deps());
  await h.fire("session_start", { type: "session_start" });
  await h.runTurn();
  assert.equal(core.isParked(), true);
  const command = h.commands.get("keepalive");
  t.after(async () => {
    await h.fire("session_shutdown", { type: "session_shutdown" });
    h.cleanup();
    rmSync(homeDir, { recursive: true, force: true });
  });
  return { ...h, core, command };
}

test("status shows the park, usage bars and reset times", async (t) => {
  const h = await setup(t);
  await h.command.handler("status", h.ctx);
  const text = h.notifications.at(-1).text;
  const at = (ms) => { const d = new Date(ms); return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; };
  const lines = text.split("\n");
  assert.equal(lines[0], `한도  ⏸ 한도 대기 · ${at(1_700_000_060_000)} 재개 (1분 뒤)`);
  assert.equal(lines[1], `      5시간 ${"█".repeat(19)}░ 95%   리셋 ${at(1_700_000_060_000)}`);
  assert.equal(lines[2], `      7일   ██${"░".repeat(18)} 10%   리셋 ${at(1_700_000_120_000)}`);
  assert.doesNotMatch(text, /1700000060000/);
});

test("status reports parked unknown reset and the watch state when not parked", async (t) => {
  const h = await setup(t);
  h.core.state.resetAt = null;
  await h.command.handler("status", h.ctx);
  assert.equal(h.notifications.at(-1).text.split("\n")[0], "한도  ⏸ 한도 대기 · 재개 시각 미정");
  h.core.state.parkState = "ok";
  await h.command.handler("status", h.ctx);
  assert.equal(h.notifications.at(-1).text.split("\n")[0], "한도  🔄 감시 중");
});

test("status slot: idle mark when not parked, cleared by off, back on on", async (t) => {
  const h = await setup(t);
  await h.command.handler("resume", h.ctx);
  assert.equal(h.statusLines.get("omo-keepalive"), "🔄");
  await h.command.handler("off", h.ctx);
  assert.equal(h.statusLines.has("omo-keepalive"), false);
  h.writeHomeJson("usage.json", { "anthropic-subscription": { five_hour: { utilization: 10, resetAt: 1_700_000_060_000 } } });
  await h.command.handler("on", h.ctx);
  assert.equal(h.core.isParked(), false);
  assert.equal(h.statusLines.get("omo-keepalive"), "🔄");
});

test("a user message during park runs normally but keeps goal paused and task blocked", async (t) => {
  const h = await setup(t);
  const result = await h.runTurn({ prompt: "hello", tools: ["task"] });
  assert.deepEqual(result.blocked.map((item) => item.toolName), ["task"]);
  assert.equal(h.goalStore.goal.status, "paused");
  assert.equal(h.core.isParked(), true);
  assert.equal(h.statusLines.get("omo-keepalive") !== undefined, true);
});

test("resume, off, and external off each restart an idle owned goal exactly once", async (t) => {
  for (const action of ["resume", "off", "external"]) {
    const h = await setup(t);
    if (action === "external") {
      h.writeHomeJson(".omo/keepalive/control/command-test.json", { v: 1, mode: "off" });
      await h.fire("agent_settled", { type: "agent_settled" });
    } else {
      await h.command.handler(action, h.ctx);
    }
    assert.equal(h.goalStore.goal.status, "active", `${action} resumes the owned goal`);
    assert.equal(h.queuedTurns.length, 1, `${action} queues one continuation`);
    assert.equal(h.sentUserMessages.length, 0, `${action} sends no user message`);
    assert.equal(h.eventsEmitted.filter((event) => event.name === "goal_store_changed").length, 1);
    assert.equal(h.core.isParked(), false);
    rmSync(h.tmpHome, { recursive: true, force: true });
  }
});

test("manual park forces park-wait until reset, then off releases it and stops polling", async (t) => {
  const h = await setup(t);
  await h.command.handler("resume", h.ctx);
  h.core.state.decision = { state: "park-wait", window: "five_hour", resetAt: 1_700_000_060_000, reason: "95%" };
  await h.command.handler("park", h.ctx);
  assert.equal(h.core.state.parkState, "park-wait");
  assert.equal(h.core.state.source, "manual");
  h.writeHomeJson("usage.json", {
    "anthropic-subscription": {
      five_hour: { utilization: 10, resetAt: 1_700_000_060_000 },
      seven_day: { utilization: 10, resetAt: 1_700_000_120_000 },
    },
  });
  const continuationsBeforeReset = h.queuedTurns.length;
  await h.clock.tick(60_000 + h.core.config.resumeGraceMs);
  assert.equal(h.core.state.parkState, "ok", "manual park releases after reset when usage is ok");
  assert.equal(h.goalStore.goal.status, "active");
  assert.equal(h.queuedTurns.length - continuationsBeforeReset, 1, "reset queues exactly one continuation");
  assert.equal(h.sentUserMessages.length, 0);
  h.core.state.decision = { state: "park-wait", window: "five_hour", resetAt: h.clock.now() + 60_000, reason: "95%" };
  await h.command.handler("park", h.ctx);
  assert.equal(h.core.state.parkState, "park-wait");
  await h.command.handler("off", h.ctx);
  assert.equal(h.core.state.parkState, "ok");
  const polls = h.core.state.lastPollAt;
  await h.clock.tick(5 * 60_000);
  await h.runTurn();
  assert.equal(h.core.state.lastPollAt, polls);
});

test("external off on the next timer tick releases park and owned goal", async (t) => {
  const h = await setup(t);
  h.writeHomeJson(".omo/keepalive/control/command-test.json", { v: 1, mode: "off" });
  await h.clock.tick(120_000);
  assert.equal(h.core.state.mode, "off");
  assert.equal(h.core.isParked(), false);
  assert.equal(h.goalStore.goal.status, "active");
  assert.equal(h.queuedTurns.length, 1);
});

test("invalid subcommand prints usage and changes no state", async (t) => {
  const h = await setup(t);
  const before = structuredClone(h.core.state);
  await h.command.handler("bogus", h.ctx);
  assert.match(h.notifications.at(-1).text, /Usage: \/keepalive/);
  assert.deepEqual(h.core.state, before);
});

test("busy release queues no message and restarts the goal once at agent_settled", async (t) => {
  const h = await setup(t, { idle: false });
  await h.command.handler("resume", h.ctx);
  assert.equal(h.sentUserMessages.length, 0);
  assert.equal(h.eventsEmitted.filter((event) => event.name === "goal_store_changed").length, 0);
  h.setIdle(true);
  await h.fire("agent_settled", { type: "agent_settled" });
  assert.equal(h.eventsEmitted.filter((event) => event.name === "goal_store_changed").length, 1);
});

test("manual park under the threshold parks nothing and prints one Korean line saying so", async (t) => {
  const h = await setup(t);
  await h.command.handler("resume", h.ctx);
  h.core.state.decision = { state: "ok", window: null, resetAt: null, reason: null };
  const before = h.notifications.length;
  await h.command.handler("park", h.ctx);
  assert.equal(h.core.state.parkState, "ok");
  assert.equal(h.notifications.length - before, 1);
  assert.match(h.notifications.at(-1).text, /^keepalive: 지금은 사용량이 임계치 아래/);
});

test("text settings list, update thresholds, reject invalid values, and complete", async (t) => {
  const h = await setup(t);
  const definition = h.commands.get("keepalive");
  await h.command.handler("set", h.ctx);
  assert.match(h.notifications.at(-1).text, /threshold 5h/);
  await h.command.handler("set threshold 7d 97", h.ctx);
  assert.equal(h.readHomeJson(".omo/keepalive/config.json").thresholds.sevenDay, 97);
  assert.match(h.notifications.at(-1).text, /^keepalive: 7일 임계치 97%/);
  await h.command.handler("set threshold 5h 120", h.ctx);
  assert.equal(h.notifications.at(-1).level, "warning");
  assert.equal(h.core.config.thresholds.fiveHour, 90);
  assert.ok(definition.getArgumentCompletions("set th").some((x) => x.value === "set threshold"));
  assert.ok(definition.getArgumentCompletions("").some((x) => x.value === "set"));
});

test("text prefix lists settings and a threshold change releases a park", async (t) => {
  const h = await setup(t);
  await h.command.handler("set threshold", h.ctx);
  assert.ok(h.notifications.at(-1).text.startsWith("keepalive 설정 · 바꾸기: /keepalive set <항목> <값>"));
  await h.command.handler("set threshold 5h 96", h.ctx);
  assert.equal(h.core.isParked(), false);
});

test("TUI settings screen opens, saves a threshold, and focuses wait", async (t) => {
  const h = await setup(t);
  const calls = [];
  let component;
  let closed = false;
  const tui = { requestRender() {} };
  const theme = { bold: (s) => s, fg: (_c, s) => s };
  const ctx = {
    ...h.ctx, mode: "tui",
    ui: { ...h.ctx.ui, custom: async (factory, opts) => {
      calls.push(opts);
      component = await factory(tui, theme, { matches: () => false }, (r) => { closed = r ?? true; });
    } },
  };
  await h.command.handler("set", ctx);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].overlay, true);
  let rendered = component.render(80).join("\n");
  assert.match(rendered, /keepalive 설정/);
  assert.match(rendered, /5시간 임계치/);
  assert.match(rendered, /90%  \(지금 95%\)/);
  component.handleInput("\x1b[C");
  component.handleInput("s");
  assert.equal(h.readHomeJson(".omo/keepalive/config.json").thresholds.fiveHour, 91);
  assert.equal(h.core.config.thresholds.fiveHour, 91);
  // Usage is 95%: raising the threshold to 96 from the screen releases this session's park, with no watcher event.
  const released = new Promise((resolve) => h.core.onTransition((_prev, next) => { if (next.parkState === "ok") resolve(); }));
  for (let i = 0; i < 5; i++) component.handleInput("\x1b[C");
  component.handleInput("s");
  assert.equal(h.core.config.thresholds.fiveHour, 96);
  await released;
  assert.equal(h.core.isParked(), false);
  component.handleInput("q");
  assert.equal(closed, true);
  await h.command.handler("set wait claude", ctx);
  assert.match(component.render(100).join("\n"), /▸ Claude 리셋/);
});

test("a tall terminal shows every setting row without scrolling", async (t) => {
  const h = await setup(t);
  let component;
  const theme = { bold: (s) => s, fg: (_c, s) => s };
  const open = async (rows) => {
    const ctx = {
      ...h.ctx, mode: "tui",
      ui: { ...h.ctx.ui, custom: async (factory) => { component = await factory({ terminal: { rows }, requestRender() {} }, theme, { matches: () => false }, () => {}); } },
    };
    await h.command.handler("set", ctx);
    return component.render(120).join("\n");
  };
  const tall = await open(50);
  assert.match(tall, /5시간 임계치/);
  assert.match(tall, /ChatGPT 리셋/);
  const short = await open(24);
  assert.match(short, /5시간 임계치/);
  assert.doesNotMatch(short, /90%가 돌아오는 시간/);
  assert.ok(short.split("\n").length <= Math.floor(24 * 0.8), "the screen fits in 80% of a 24-row terminal");
});
