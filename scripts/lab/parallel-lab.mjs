// End-to-end check of "one tab per Flow project" against a STAND-IN for Flow (mock-flow.mjs), in a real Chrome:
//   node scripts/lab/parallel-lab.mjs
// It starts the stand-in on https://127.0.0.1:8443, a throwaway Chrome that resolves flow.google.com to it, and the
// built MCP server (dist/index.js) with its own home, port and output folder, then drives it through the MCP tools the
// way an assistant does. No Google account, no credits, nothing of the user's is touched. It proves flow-mcp's own
// machinery (tabs, lanes, downloads from several tabs at once) - not Flow's page, which only a live run can.
// Needs Google Chrome and openssl; on a machine with no display it uses xvfb-run.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { startMockFlow } from "./mock-flow.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const scratch = mkdtempSync(join(tmpdir(), "flow-lab-"));
const CDP = Number(process.env.LAB_CDP_PORT ?? 9455);
const MOCK = Number(process.env.LAB_MOCK_PORT ?? 8443);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// 1. The stand-in, behind a throwaway certificate.
execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=flow.google.com", "-keyout", join(scratch, "key.pem"), "-out", join(scratch, "cert.pem")], { stdio: "ignore" });
const mock = await startMockFlow({ port: MOCK, key: readFileSync(join(scratch, "key.pem")), cert: readFileSync(join(scratch, "cert.pem")) });

// 2. A Chrome of its own: its own profile, and flow.google.com answered by the stand-in.
const chromePath = process.env.LAB_CHROME ?? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome"].find((p) => existsSync(p));
assert.ok(chromePath, "Google Chrome not found; set LAB_CHROME");
const chromeArgs = [
  `--user-data-dir=${join(scratch, "profile")}`, `--remote-debugging-port=${CDP}`, "--no-first-run", "--no-default-browser-check",
  `--host-resolver-rules=MAP flow.google.com 127.0.0.1:${MOCK}`, "--ignore-certificate-errors", "--no-proxy-server", "--window-size=1300,900",
  ...(process.platform === "linux" ? ["--no-sandbox"] : []), "about:blank",
];
const headless = process.platform === "linux" && !process.env.DISPLAY;
const chrome = headless ? spawn("xvfb-run", ["-a", "-s", "-screen 0 1400x1000x24", chromePath, ...chromeArgs], { stdio: "ignore" }) : spawn(chromePath, chromeArgs, { stdio: "ignore" });
const cdp = (path, init) => fetch(`http://127.0.0.1:${CDP}${path}`, init).then((r) => r.json());
for (let i = 0; i < 60; i++) {
  if (await cdp("/json/version").then(() => true, () => false)) break;
  await sleep(500);
}
const uuid = (n) => `${String(n).repeat(8)}-aaaa-bbbb-cccc-${String(n).repeat(12)}`;
const P = [uuid(1), uuid(2), uuid(3)];
const openTab = (id) => cdp(`/json/new?https://flow.google.com/project/${id}`, { method: "PUT" });
for (const id of P) await openTab(id);
// The blank first tab goes, so the default tab is project 1.
for (const t of await cdp("/json")) if (t.url === "about:blank") await fetch(`http://127.0.0.1:${CDP}/json/close/${t.id}`);
await sleep(1500);

// 3. The MCP server as an assistant sees it.
const env = {
  ...process.env,
  FLOW_MCP_HOME: join(scratch, "home"), FLOW_MCP_OUTPUT: join(scratch, "out"), FLOW_MCP_PORT: String(process.env.LAB_API_PORT ?? 8799), FLOW_MCP_CDP_PORT: String(CDP),
  FLOW_MCP_PAUSE_MIN_S: "1", FLOW_MCP_PAUSE_MAX_S: "2", FLOW_MCP_STAGGER_MIN_S: "1", FLOW_MCP_STAGGER_MAX_S: "2",
};
delete env.FLOW_MCP_PARALLEL;
const client = new Client({ name: "parallel-lab", version: "0" });
await client.connect(new StdioClientTransport({ command: "node", args: [join(root, "dist", "index.js")], env, stderr: "inherit" }));
const call = async (name, args = {}) => {
  const out = await client.callTool({ name, arguments: args }, undefined, { timeout: 600_000 });
  const data = JSON.parse(out.content[0].text);
  if (out.isError) throw new Error(`${name}: ${data.error}`);
  return data;
};
const waitAll = async (label) => {
  for (;;) {
    const w = await call("flow_wait", { timeout_seconds: 30 });
    say(label, w.jobs.map((j) => `${j.scene}@${(j.flow_project ?? "default").slice(0, 2)}:${j.status}${j.progress ? ` ${j.progress}` : ""}`).join("  "), w.pacing ?? "");
    if (w.finished) return w.jobs;
  }
};
// What a downloaded file says about itself (the stand-in writes it after the file's first 12 bytes).
const tagOf = (file) => JSON.parse(readFileSync(file).subarray(12).toString());
const results = [];
const check = (name, fn) => Promise.resolve().then(fn).then(
  () => { results.push([name, true]); say("PASS", name); },
  (err) => { results.push([name, false, err.message]); say("FAIL", name, "-", err.message); },
);
const span = (j, all) => all.find((x) => x.id === j.id);

try {
  // ---- A. status lists the project tabs
  let status = await call("flow_status", { detailed: true });
  await check("flow_status lists every open project tab, with one marked default", () => {
    assert.deepEqual(status.tabs.map((t) => t.flow_project).sort(), [...P].sort());
    assert.equal(status.tabs.filter((t) => t.default).length, 1);
    assert.equal(status.flow.signedIn && status.flow.inProject, true);
    assert.equal(status.flow.credits_remaining, 1000);
    assert.equal(status.parallel.max_tabs, 3);
  });
  const defaultProject = status.tabs.find((t) => t.default).flow_project;

  // ---- B. three projects at once: an image and a short clip in each
  const t0 = Date.now();
  const queued = [];
  for (const [n, id] of P.entries()) {
    const out = await call("flow_generate", {
      project: `Lab${n + 1}`, flow_project: id, max_credits: 30,
      scenes: [
        { type: "image", prompt: `Still for project ${n + 1}: a red kettle on a stove`, aspect_ratio: "16:9" },
        { type: "video", prompt: `Clip for project ${n + 1}: the kettle starts to whistle`, duration: 4, resolution: "360p", aspect_ratio: "9:16" },
      ],
    });
    queued.push(...out.jobs.map((j) => ({ ...j, n: n + 1, want: id })));
  }
  const jobsB = await waitAll("B");
  const tookB = (Date.now() - t0) / 1000;
  const raw = await call("flow_status", { detailed: false });
  await check("all six jobs finished", () => assert.deepEqual(jobsB.map((j) => j.status), Array(6).fill("done"), JSON.stringify(jobsB.filter((j) => j.status !== "done").map((j) => j.error))));
  await check("every file is the one its own job asked for, from its own project", () => {
    for (const q of queued) {
      const done = span(q, jobsB);
      assert.equal(done.files.length, 1, `${q.scene} of project ${q.n} saved ${done.files.length} files`);
      const tag = tagOf(done.files[0]);
      assert.equal(tag.project, q.want, `${done.files[0]} came from project ${tag.project.slice(0, 2)}, wanted ${q.want.slice(0, 2)}`);
      assert.equal(tag.prompt.includes(`project ${q.n}:`), true, `${done.files[0]} holds "${tag.prompt.slice(0, 60)}"`);
      assert.match(done.files[0], new RegExp(`Lab${q.n}/scene-0[12]\\.(png|mp4)$`));
      assert.equal(/\.png$/.test(done.files[0]), /^Still/.test(tag.prompt) || /Still for/.test(tag.prompt));
    }
  });
  await check("the three projects really overlapped, and each project ran its own jobs in order", () => {
    const at = (j) => [Date.parse(j.started), Date.parse(j.finished)];
    const overlap = (a, b) => at(a)[0] < at(b)[1] && at(b)[0] < at(a)[1];
    const byProject = P.map((id) => raw.jobs.filter((j) => j.flow_project === id).slice(0, 2));
    // Every pair of projects had jobs running at the same moment...
    for (let x = 0; x < 3; x++) for (let y = x + 1; y < 3; y++) assert.ok(byProject[x].some((a) => byProject[y].some((b) => overlap(a, b))), `projects ${x + 1} and ${y + 1} never overlapped`);
    // ...while inside a project the clip only started after the still was finished.
    for (const [still, clip] of byProject) assert.ok(at(clip)[0] >= at(still)[1], "a project ran two jobs at once");
    const worked = raw.jobs.slice(0, 6).reduce((sum, j) => sum + (at(j)[1] - at(j)[0]) / 1000, 0);
    say(`   six jobs: ${worked.toFixed(0)} s of work done in ${tookB.toFixed(0)} s`);
    assert.ok(tookB < worked * 0.75, `six jobs took ${tookB.toFixed(0)} s for ${worked.toFixed(0)} s of work`);
  });
  await check("a clip's quoted cost is its own (4 s at 360p = 4 credits)", () => {
    for (const j of jobsB.filter((x) => /scene-02/.test(x.scene))) assert.equal(j.credits, 4);
    for (const j of jobsB.filter((x) => /scene-01/.test(x.scene))) assert.equal(j.credits, 0);
  });

  // ---- C. a tab that is working refuses a listing; an idle one answers at the same time
  const busy = await call("flow_generate", { project: "Lab1", flow_project: P[0], scenes: [{ type: "video", prompt: "Clip for project 1: steam rises slowly", duration: 4, resolution: "360p" }] });
  let refused = "";
  for (let i = 0; i < 40 && !refused; i++) {
    await sleep(500);
    refused = await call("flow_assets", { flow_project: P[0] }).then(() => "", (e) => e.message);
  }
  const idle = await call("flow_assets", { flow_project: P[1] });
  await check("a listing is refused only for the project whose tab is working", () => {
    assert.match(refused, /A job is running in that Flow project's tab/);
    assert.equal(idle.length, 2);
    assert.deepEqual(idle.map((a) => a.kind).sort(), ["image", "video"]);
  });
  await waitAll("C");

  // ---- D. a new project in a tab of its own, and a project with no tab open yet
  const made = await call("flow_new_project", { title: "Lab four", new_tab: true });
  const unopened = uuid(5);
  await check("flow_new_project with new_tab opens its own tab and leaves the default alone", async () => {
    assert.match(made.flow_project, /^[0-9a-f-]{36}$/);
    assert.equal(made.title, "Lab four");
    const now = await call("flow_status", { detailed: false });
    assert.equal(now.tabs.find((t) => t.default).flow_project, defaultProject);
    assert.equal(now.tabs.some((t) => t.flow_project === made.flow_project && t.title === "Lab four"), true);
  });
  const d1 = await call("flow_generate", { project: "Lab4", flow_project: made.flow_project, scenes: [{ type: "image", prompt: "Still for project 4: a blue door" }] });
  const d2 = await call("flow_generate", { project: "Lab5", flow_project: `https://flow.google.com/project/${unopened}?hl=en`, scenes: [{ type: "image", prompt: "Still for project 5: a green bicycle", variants: 2 }] });
  const d3 = await call("flow_generate", { project: "LabDefault", scenes: [{ type: "image", prompt: "Still for the default tab: a yellow umbrella" }] });
  const jobsD = await waitAll("D");
  await check("work goes to the new tab, to a tab opened for an unopened project, and to the default tab", () => {
    const f1 = span(d1.jobs[0], jobsD), f2 = span(d2.jobs[0], jobsD), f3 = span(d3.jobs[0], jobsD);
    assert.equal(tagOf(f1.files[0]).project, made.flow_project);
    assert.equal(f2.files.length, 2, "two variants, two files");
    for (const f of f2.files) assert.equal(tagOf(f).project, unopened);
    assert.notEqual(tagOf(f2.files[0]).media, tagOf(f2.files[1]).media);
    assert.equal(d3.flow_project, defaultProject);
    assert.equal(tagOf(f3.files[0]).project, defaultProject);
  });

  // ---- E. upscaled downloads from three tabs at the same moment
  const e = [];
  for (const [n, id] of P.entries()) e.push(await call("flow_generate", { project: `Lab${n + 1}`, flow_project: id, scenes: [{ type: "image", prompt: `Still for project ${n + 1}: upscaled lighthouse`, download_quality: "upscaled" }] }));
  const jobsE = await waitAll("E");
  await check("slow downloads that overlap still land with their own jobs", () => {
    for (const [n, out] of e.entries()) {
      const tag = tagOf(span(out.jobs[0], jobsE).files[0]);
      assert.equal(tag.project, P[n]);
      assert.equal(tag.quality, "upscaled");
      assert.match(tag.title, new RegExp(`^Lab${n + 1}-scene-`));
    }
  });

  // ---- E2. two projects downloading into one local folder at the same moment
  const [g1, g2] = await Promise.all([
    call("flow_download", { project: "Shared", assets: ["Lab1-scene-01"], flow_project: P[0] }),
    call("flow_download", { project: "Shared", assets: ["Lab2-scene-01"], flow_project: P[1] }),
  ]);
  await check("two projects fetched into one folder at once get different file names, each with its own picture", () => {
    assert.notEqual(g1.files[0], g2.files[0]);
    assert.deepEqual([g1.files[0], g2.files[0]].map((f) => f.match(/clip-0\d/)[0]).sort(), ["clip-01", "clip-02"]);
    assert.equal(tagOf(g1.files[0]).project, P[0]);
    assert.equal(tagOf(g2.files[0]).project, P[1]);
  });

  // ---- F. back to one at a time
  await call("flow_parallel", { max_tabs: 1 });
  const f = [];
  for (const [n, id] of P.entries()) f.push(await call("flow_generate", { project: `Lab${n + 1}`, flow_project: id, scenes: [{ type: "image", prompt: `Still for project ${n + 1}: one at a time` }] }));
  let peak = 0;
  for (;;) {
    const s = await call("flow_status", { detailed: false });
    peak = Math.max(peak, s.jobs.filter((j) => j.status === "running").length);
    if (!s.jobs.some((j) => j.status === "queued" || j.status === "running")) break;
    await sleep(700);
  }
  await check("with max_tabs 1 nothing overlaps", () => assert.equal(peak, 1));
  await check("nothing is left behind in the download folder", () => {
    const left = existsSync(join(scratch, "home", "downloads")) ? readdirSync(join(scratch, "home", "downloads")) : [];
    assert.deepEqual(left, []);
  });
} finally {
  await client.close().catch(() => {});
  chrome.kill();
  if (headless) spawn("pkill", ["-f", join(scratch, "profile")]);
  mock.server.close();
  await sleep(500);
  if (!process.env.LAB_KEEP) rmSync(scratch, { recursive: true, force: true });
}
const failed = results.filter((r) => !r[1]);
console.log(`\n${results.length - failed.length} of ${results.length} checks passed.`);
process.exit(failed.length ? 1 : 0);
