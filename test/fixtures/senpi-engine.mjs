import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { senpiDistCandidates } from "../../extension/core.mjs";

// Test the installed package, not the presence of one private JS file that used to ship.
export function installedEngine() {
  const candidates = [...senpiDistCandidates(), join(homedir(), ".bun/install/global/node_modules/@code-yeongyu/senpi/dist")];
  for (const dist of candidates) {
    const root = dirname(dist);
    if (!existsSync(join(root, "package.json"))) continue;
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    if (pkg.name !== "@code-yeongyu/senpi") continue;
    return { root, entry: pathToFileURL(join(root, pkg.main)).href, argv1: join(dist, "bundle/cli.js") };
  }
  throw new Error("Engine tests need an installed omo-ai (point OMO_BIN at bin/omo.js)");
}

export async function loadBuiltin(id, cwd) {
  const { root, entry } = installedEngine();
  const legacy = join(root, "dist/core/extensions/loader.js");
  if (existsSync(legacy)) {
    const load = (p) => import(pathToFileURL(join(root, "dist/core", p)).href);
    const [{ ExtensionRunner }, { createExtensionRuntime, loadExtensionFromFactory }, { createEventBus }, { default: factory }, { convertToLlm }] =
      await Promise.all(["extensions/runner.js", "extensions/loader.js", "event-bus.js", `extensions/builtin/${id}/index.js`, "messages.js"].map(load));
    const runtime = createExtensionRuntime(), bus = createEventBus();
    return { ext: await loadExtensionFromFactory(factory, cwd, bus, runtime), ExtensionRunner, runtime, bus, convertToLlm };
  }
  const { DefaultResourceLoader, SettingsManager, ExtensionRunner, createExtensionRuntime, createEventBus, convertToLlm } = await import(entry);
  const runtime = createExtensionRuntime(), bus = createEventBus();
  // Load just this builtin: never discover extensions or run startup hooks from the user's profile.
  const loader = new DefaultResourceLoader({ cwd, agentDir: cwd, eventBus: bus, settingsManager: SettingsManager.inMemory({ enabledBuiltinExtensions: [] }) });
  const { extensions, errors } = await loader.loadExtensionPaths([`builtin:${id}`], runtime);
  if (errors.length || !extensions[0]) throw new Error(`Cannot load builtin:${id}: ${JSON.stringify(errors)}`);
  return { ext: extensions[0], ExtensionRunner, runtime, bus, convertToLlm };
}
