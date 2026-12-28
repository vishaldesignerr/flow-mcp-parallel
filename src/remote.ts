import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative } from "node:path";
import { HOME_DIR } from "./chrome.js";
import { captionPreviewHere, captionSetupHere, captionsHere, narrateHere, presenterHere, transcribeHere, voicesHere, type Core } from "./core.js";
import { stageCopy } from "./flow.js";
import { PORT, TOKEN_FILE } from "./server.js";

// The owner process may not be allowed to read the folders macOS protects per app (Claude Desktop's own flow-mcp got
// EPERM on a reference under ~/Desktop), while this process can. So files there are copied into HOME_DIR/uploads
// before the job is handed over, and the owner gets that path instead.
const PROTECTED = ["Desktop", "Documents", "Downloads"].map((d) => join(homedir(), d));
const FILE_KEYS = new Set(["first_frame", "last_frame", "reference_images", "image"]);

function handOver(path: string, seen: Map<string, string>): string {
  if (!isAbsolute(path) || !existsSync(path)) return path;
  const inside = (dir: string) => {
    const rel = relative(dir, path);
    return !rel.startsWith("..") && !isAbsolute(rel);
  };
  if (!PROTECTED.some(inside)) return path;
  const done = seen.get(path);
  if (done) return done;
  const dir = join(HOME_DIR, "uploads");
  mkdirSync(dir, { recursive: true });
  // Hand-over copies are only needed until the job has uploaded them: clear out any older than a week.
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    try {
      if (/^ho-/.test(f) && Date.now() - statSync(p).mtimeMs > 7 * 86400_000) rmSync(p);
    } catch {}
  }
  const dest = join(dir, `ho-${Date.now().toString(36)}-${basename(path)}`);
  stageCopy(path, dest);
  seen.set(path, dest);
  return dest;
}

export function stageFiles(value: unknown, key = "", seen = new Map<string, string>()): unknown {
  if (Array.isArray(value)) return value.map((v) => stageFiles(v, key, seen));
  if (typeof value === "string") return FILE_KEYS.has(key) ? handOver(value, seen) : value;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, stageFiles(v, k, seen)]));
  }
  return value;
}

// Used when another flow-mcp process (Studio or a second Claude client) already owns the Flow tab and queue.
async function call(method: string, args: unknown): Promise<unknown> {
  const res = await fetch(`http://127.0.0.1:${PORT}/api/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-flow-token": readFileSync(TOKEN_FILE, "utf8").trim() },
    body: JSON.stringify(args ?? {}),
  });
  const data = (await res.json()) as { error?: string };
  if (!res.ok) throw new Error(data.error ?? `flow-mcp owner process answered ${res.status}`);
  return data;
}

// An owner from before 2026-12-28 knows nothing of project tabs and would drop `flow_project` without a word (unknown
// keys are stripped), so the work would land in whatever project its one tab had open. Asked for by name, that must
// fail loudly instead. The owner says so itself in /api/health.
let ownerHasTabs = false;
async function needsTabs(a: unknown): Promise<void> {
  const args = (a ?? {}) as Record<string, unknown>;
  if (ownerHasTabs || (args.flow_project === undefined && args.new_tab === undefined && args.max_tabs === undefined)) return;
  const health = (await fetch(`http://127.0.0.1:${PORT}/api/health`, { signal: AbortSignal.timeout(5000) }).then(
    (r) => r.json(),
    () => null,
  )) as { tabs?: boolean } | null;
  if (health?.tabs) {
    ownerHasTabs = true;
    return;
  }
  throw new Error(
    "The Flow process that owns the queue is an older version without project tabs, so this was not sent: it would have run in whatever project that process has open. " +
      "Close Flow Studio if it is running, then fully quit and reopen this app so the new version takes over, and try again.",
  );
}
const tabCall = async (method: string, args: unknown): Promise<unknown> => {
  await needsTabs(args);
  return call(method, args);
};

export class RemoteCore implements Core {
  status = (a: unknown) => call("status", a);
  generate = (a: unknown) => tabCall("generate", stageFiles(a));
  cancel = (a: unknown) => call("cancel", a);
  retry = (a: unknown) => call("retry", a);
  assets = (a: unknown) => tabCall("assets", a);
  download = (a: unknown) => tabCall("download", a);
  assemble = (a: unknown) => call("assemble", a);
  techniques = (a: unknown) => call("techniques", a);
  // Run here, not in the owner: they never touch Chrome, and the owner may be running older code.
  voices = voicesHere;
  narrate = narrateHere;
  new_project = (a: unknown) => tabCall("new_project", a);
  character = (a: unknown) => tabCall("character", stageFiles(a));
  characters = (a: unknown) => tabCall("characters", a ?? {});
  character_edit = (a: unknown) => tabCall("character_edit", a);
  edit = (a: unknown) => tabCall("edit", a);
  extend = (a: unknown) => tabCall("extend", a);
  trash = (a: unknown) => tabCall("trash", a);
  // Always asks the owner whether it has tabs: an older one has no such setting to read or change.
  parallel = async (a: unknown) => {
    await needsTabs({ max_tabs: 0, ...((a ?? {}) as object) });
    return call("parallel", a);
  };
  discard = (a: unknown) => call("discard", a);
  set_key = (a: unknown) => call("set_key", a);
  continue_shot = (a: unknown) => tabCall("continue_shot", stageFiles(a));
  agent = (a: unknown) => tabCall("agent", stageFiles(a));
  outputs = () => call("outputs", {});
  // Captions, like narration, run here: they never touch the Flow Chrome.
  transcribe = transcribeHere;
  caption_preview = captionPreviewHere;
  captions = captionsHere;
  presenter = presenterHere;
  caption_setup = captionSetupHere;

  // Long waits are split up so no single HTTP request outlives fetch's header timeout.
  async wait(a: { job_ids?: string[]; timeout_seconds: number }): Promise<unknown> {
    const deadline = Date.now() + a.timeout_seconds * 1000;
    for (;;) {
      const left = Math.ceil((deadline - Date.now()) / 1000);
      const out = (await call("wait", { ...a, timeout_seconds: Math.max(5, Math.min(120, left)) })) as { finished: boolean };
      if (out.finished || left <= 120) return out;
    }
  }
}
