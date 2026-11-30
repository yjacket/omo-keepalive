import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { installedEngine } from "./fixtures/senpi-engine.mjs";
import { createClaudeForkPinger, findSenpiRoot, findCodexApiFile, loadHostDeps } from "../extension/keepwarm/subscription-warm.mjs";

test("installed senpi supplies message conversion and Codex; Claude reports its real fork capability without a request", async () => {
  const { root, argv1 } = installedEngine();
  const found = findSenpiRoot({ argv: ["node", argv1], env: {}, listDir: () => [] });
  assert.equal(found?.replaceAll("\\", "/"), root.replaceAll("\\", "/"));
  assert.ok(findCodexApiFile(found));
  const { convertToLlm, piAi } = await loadHostDeps(found);
  assert.equal(typeof convertToLlm, "function");
  assert.equal(typeof piAi.warmPromptCache, "function");
  const pinger = createClaudeForkPinger({ senpiRoot: found });
  const ctx = { sessionManager: { getSessionFile: () => undefined } };
  const bundled = !existsSync(join(root, "dist/core/extensions/builtin/anthropic-subscription/options.js"));
  const probe = await pinger.probe({ ctx });
  assert.equal(probe.reason, bundled ? "fork_builder_unavailable" : "no_sdk_binding");
  if (bundled) {
    assert.match(probe.detail, /query options/i);
    await assert.rejects(pinger.ping({ ctx }), (e) => e.kind === "unsupported" && e.message === probe.detail);
  }
});
