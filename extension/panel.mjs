const WINDOW_NAME = { five_hour: "5시간", seven_day: "7일" };
const THRESHOLD_KEY = { five_hour: "fiveHour", seven_day: "sevenDay" };
const BAR_CELLS = 20;
const FORECAST_SPAN_MS = 60 * 60_000;
const FORECAST_MIN_SPAN_MS = 10 * 60_000;

// Display cells in a terminal: Hangul, CJK and emoji take two.
export function cells(text) {
  let n = 0;
  const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  for (const { segment } of segmenter.segment(text)) {
    const first = segment.codePointAt(0);
    const wide = (first >= 0x1100 && first <= 0x115f) || (first >= 0x2e80 && first <= 0xa4cf)
      || (first >= 0xac00 && first <= 0xd7a3) || (first >= 0xf900 && first <= 0xfaff)
      || (first >= 0xfe30 && first <= 0xfe4f) || (first >= 0xff00 && first <= 0xff60);
    const emoji = /\p{Extended_Pictographic}/u.test(segment)
      && (segment.includes("\ufe0f") || first >= 0x1f000);
    n += wide || emoji ? 2 : 1;
  }
  return n;
}
const pad = (text, width) => text + " ".repeat(Math.max(0, width - cells(text)));

export function bar(percent, width = BAR_CELLS) {
  const full = Math.max(0, Math.min(width, Math.round((percent / 100) * width)));
  return "█".repeat(full) + "░".repeat(width - full);
}

export function tokens(n) {
  if (!(n > 0)) return "0";
  if (n >= 1e6) return `${Math.round(n / 1e5) / 10}M`;
  if (n >= 1e3) return `${Math.round(n / 100) / 10}K`;
  return String(Math.round(n));
}

export function duration(ms) {
  const min = Math.max(0, Math.round(ms / 60_000));
  if (min < 60) return `${min}분`;
  const h = Math.floor(min / 60);
  return min % 60 === 0 ? `${h}시간` : `${h}시간 ${min % 60}분`;
}

// When the window reaches the threshold at the rate of the last hour; null without enough rise to tell.
export function forecastThreshold(history, kind, threshold, nowMs) {
  const points = (history ?? []).filter((e) => Number.isFinite(e?.util?.[kind]) && nowMs - e.t <= FORECAST_SPAN_MS && e.t <= nowMs);
  if (points.length < 2) return null;
  const first = points[0];
  const last = points.at(-1);
  if (last.t - first.t < FORECAST_MIN_SPAN_MS || last.util[kind] >= threshold) return null;
  const rate = (last.util[kind] - first.util[kind]) / (last.t - first.t);
  if (!(rate > 0)) return null;
  return last.t + (threshold - last.util[kind]) / rate;
}

function limitLines({ state, config, now, hhmm, statusText }) {
  const lines = [];
  const parked = state.parkState === "park-wait" || state.parkState === "park-exit";
  let head;
  if (state.mode === "off") head = "⏹ 꺼짐 (이 세션)";
  // The same words as the status line, plus how long until the resume.
  else if (parked) head = Number.isFinite(state.resetAt) && state.resetAt > now ? `${statusText} (${duration(state.resetAt - now)} 뒤)` : statusText;
  else if (state.refusalStop) head = `⛔ 재개한 goal이 ${hhmm(state.refusalStop.at)}에 정책 거부로 멈춤`;
  else head = "🔄 감시 중";
  lines.push(`한도  ${head}`);
  const windows = new Map();
  for (const s of state.snapshots ?? []) {
    for (const w of s?.windows ?? []) {
      const kind = w?.kind ?? w?.window;
      const util = w?.utilization ?? w?.used_percent;
      if (!WINDOW_NAME[kind] || !Number.isFinite(util)) continue;
      if (!windows.has(kind) || util > windows.get(kind).util) windows.set(kind, { util, resetAt: w.resetAt });
    }
  }
  const nameWidth = Math.max(0, ...[...windows.keys()].map((k) => cells(WINDOW_NAME[k])));
  for (const kind of ["five_hour", "seven_day"]) {
    const w = windows.get(kind);
    if (!w) continue;
    const reset = Number.isFinite(w.resetAt) ? `  리셋 ${hhmm(w.resetAt)}` : "";
    lines.push(`      ${pad(WINDOW_NAME[kind], nameWidth)} ${bar(w.util)} ${pad(`${Math.round(w.util)}%`, 4)}${reset}`);
  }
  if (!parked && state.mode !== "off") {
    for (const kind of ["five_hour", "seven_day"]) {
      const threshold = config.thresholds?.[THRESHOLD_KEY[kind]];
      const eta = forecastThreshold(state.usageHistory, kind, threshold, now);
      const reset = windows.get(kind)?.resetAt;
      if (eta === null || (Number.isFinite(reset) && eta >= reset)) continue;
      lines.push(`      예측  이 속도면 ${WINDOW_NAME[kind]} ${threshold}% 도달 ${hhmm(eta)}`);
      break;
    }
  }
  return lines;
}

export function renderPanel(input) {
  return limitLines(input).join("\n");
}
