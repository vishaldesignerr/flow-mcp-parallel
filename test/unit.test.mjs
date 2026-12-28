// Unit tests for the parts of flow-mcp that need no browser: run with `npm test` (it builds first).
// They load the built files in dist/, with the home and output folders pointed at a throwaway place.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

const scratch = mkdtempSync(join(tmpdir(), "flow-mcp-test-"));
process.env.FLOW_MCP_HOME = join(scratch, "home");
process.env.FLOW_MCP_OUTPUT = join(scratch, "out");
delete process.env.FLOW_MCP_PARALLEL; // the tests below expect the built-in number of tabs
after(() => rmSync(scratch, { recursive: true, force: true }));

const { inEnglish } = await import("../dist/chrome.js");
const { CLASSIC_ASPECTS, IMAGE_ASPECTS, QUOTE_LINK, extensionOf, matchScenes, newestNanoBanana } = await import("../dist/flow.js");
const { alignText } = await import("../dist/captions.js");
const { LocalCore, shapes } = await import("../dist/core.js");
const { z } = await import("zod");

describe("inEnglish", () => {
  test("adds hl=en and keeps the rest of the address", () => {
    assert.equal(inEnglish("https://flow.google.com/project/abc?x=1"), "https://flow.google.com/project/abc?x=1&hl=en");
  });
  test("replaces another language", () => {
    assert.equal(inEnglish("https://flow.google.com/?hl=es"), "https://flow.google.com/?hl=en");
  });
});

describe("newestNanoBanana", () => {
  test("picks Nano Banana 3 from the December 2026 menu", () => {
    const menu = ["🍌 Nano Banana Pro Leaving Dec 22", "🍌 Nano Banana 2 Lite", "🍌 Nano Banana 2.1", "🍌 Nano Banana 3"];
    assert.equal(newestNanoBanana(menu), 3);
  });
  test("never picks a Lite model", () => {
    assert.equal(newestNanoBanana(["Nano Banana 2.1", "Nano Banana 2.5 Lite"]), 0);
  });
  test("compares version numbers, not text", () => {
    assert.equal(newestNanoBanana(["Nano Banana 2.9", "Nano Banana 2.10"]), 1);
  });
  test("returns -1 when there is no Nano Banana", () => {
    assert.equal(newestNanoBanana(["Imagen 4", ""]), -1);
  });
});

describe("image shapes", () => {
  test("14 shapes, the five classic ones among them", () => {
    assert.equal(IMAGE_ASPECTS.length, 14);
    for (const a of CLASSIC_ASPECTS) assert.ok(IMAGE_ASPECTS.includes(a), a);
  });
});

describe("credit quote link", () => {
  test("matches Flow's quote", () => {
    for (const text of ["12 credits", "1 credit", "1,200 credits"]) assert.match(text, QUOTE_LINK);
  });
  test("ignores the low-balance banner", () => {
    for (const text of ["Add AI credits", "credits", "Get more credits"]) assert.doesNotMatch(text, QUOTE_LINK);
  });
});

describe("extensionOf", () => {
  const cases = {
    ".jpeg": [0xff, 0xd8, 0xff, 0xe0],
    ".png": [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    ".webp": [...Buffer.from("RIFF"), 0, 0, 0, 0, ...Buffer.from("WEBP")],
    ".mp4": [0, 0, 0, 0x20, ...Buffer.from("ftypisom")],
    ".gif": [...Buffer.from("GIF89a")],
    ".zip": [0x50, 0x4b, 0x03, 0x04],
    ".bin": [...Buffer.from("hello there")],
  };
  for (const [ext, bytes] of Object.entries(cases)) {
    test(`names a ${ext} by its first bytes`, () => {
      const file = join(scratch, `sniff-${ext.slice(1)}`);
      writeFileSync(file, Buffer.from([...bytes, ...Buffer.alloc(16)]));
      assert.equal(extensionOf(file), ext);
    });
  }
});

describe("matchScenes", () => {
  // Agent batches come back in any order with the prompts reworded, and a long shared style paragraph used to drown
  // the words that tell scenes apart (2026-11-07).
  const style = "Flat vector illustration, soft pastel palette, thick clean outlines, gentle paper grain texture, centred composition";
  const scenes = [
    `A red fox curled asleep under a pine tree in deep snow. ${style}`,
    `A lighthouse keeper climbing spiral stairs with a lantern. ${style}`,
    `Two otters holding hands while floating down a river. ${style}`,
    `A baker pulling a tray of croissants from a brick oven. ${style}`,
  ];
  const prompts = [
    "Otters drift down a calm river holding paws, flat vector illustration, pastel palette",
    "A sleepy red fox curled beneath a snowy pine tree, flat vector illustration",
    "Baker lifts a tray of golden croissants out of a brick oven, pastel colours",
    "Keeper of a lighthouse climbs spiral stairs holding a lantern, clean outlines",
  ];
  test("matches every reworded picture to its scene", () => {
    assert.deepEqual(matchScenes(scenes, prompts), [[1], [3], [0], [2]]);
  });
  test("leaves a scene empty when no picture fits it", () => {
    const out = matchScenes(scenes, prompts.slice(1));
    assert.deepEqual(out[2], []);
    assert.deepEqual(out[0], [0]);
  });
});

describe("alignText (caption corrections)", () => {
  const heard = [
    ["Pym", 10.3, 10.6],
    ["found", 10.62, 10.9],
    ["the", 10.92, 11.0],
    ["key", 11.02, 11.4],
    ["youriced", 12.0, 12.6],
    ["latte", 12.62, 13.0],
  ].map(([text, start, end]) => ({ text, start, end }));
  const out = alignText(heard, "Pim found the key\nyour iced latte");
  test("a corrected word takes the misheard word's time", () => {
    assert.equal(out[0].text, "Pim");
    assert.equal(out[0].start, 10.3);
  });
  test("a word split in two shares the heard word's time", () => {
    assert.deepEqual(
      out.slice(4, 6).map((w) => [w.text, w.start, w.end]),
      [
        ["your", 12, 12.3],
        ["iced", 12.3, 12.6],
      ],
    );
  });
  test("a typed line break starts a new caption", () => {
    assert.equal(out[4].br, true);
    assert.equal(out.filter((w) => w.br).length, 1);
  });
});

describe("generate refuses impossible requests before queueing anything", () => {
  const core = new LocalCore();
  const refuse = (scenes, message) => assert.rejects(core.generate({ project: "unit", scenes }), message);
  test("video in an image-only shape", () => refuse([{ type: "video", prompt: "a", aspect_ratio: "21:9" }], /video comes only in 16:9 or 9:16/));
  test("a new shape with a model that cannot draw it", () =>
    refuse([{ type: "image", prompt: "a", aspect_ratio: "4:5", model: "Nano Banana Pro" }], /come only from Nano Banana 3/));
  test("chain_previous on the first scene", () => refuse([{ type: "video", prompt: "a", chain_previous: true }], /chain_previous needs a preceding video scene/));
  test("an unknown technique", () => refuse([{ type: "image", prompt: "a", technique: "no-such-thing" }], /Unknown technique/));
});

describe("credit cap", () => {
  // A cap given once for the whole call was dropped as an unknown key, so "quote only" test clips were charged.
  test("a call-level max_credits survives validation", () => {
    const args = z.object(shapes.generate).parse({ project: "p", max_credits: 0, scenes: [{ type: "video", prompt: "a" }] });
    assert.equal(args.max_credits, 0);
    assert.equal(args.scenes[0].max_credits, undefined);
  });
});

describe("Google speech limits", async () => {
  const { perMinuteWait } = await import("../dist/gemini.js");
  test("a per-minute 429 waits as long as Google asks", () => {
    const e = { message: "Quota exceeded. Please retry in 21.5s.", details: [{ violations: [{ quotaId: "GenerateRequestsPerMinutePerProjectPerModel-FreeTier" }] }, { retryDelay: "21s" }] };
    assert.equal(perMinuteWait(e), 22);
  });
  test("a daily 429 does not wait", () => {
    const e = { message: "Quota exceeded.", details: [{ violations: [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier" }] }, { retryDelay: "3s" }] };
    assert.equal(perMinuteWait(e), undefined);
  });
});

// ---- One tab per Flow project (2026-12-28) ------------------------------------------------------------------------

describe("Flow project ids", async () => {
  const { projectIdOf, projectRef } = await import("../dist/chrome.js");
  const id = "0a1b2c3d-1111-2222-3333-444455556666";
  test("read from the grid, an edit view and an address with ?hl=en", () => {
    assert.equal(projectIdOf(`https://flow.google.com/project/${id}`), id);
    assert.equal(projectIdOf(`https://flow.google.com/project/${id}/edit/9f8e7d6c-aaaa-bbbb-cccc-ddddeeeeffff?hl=en`), id);
    assert.equal(projectIdOf(`https://labs.google/fx/tools/flow/project/${id.toUpperCase()}?hl=en`), id);
  });
  test("nothing on Flow's home page", () => {
    assert.equal(projectIdOf("https://flow.google.com/?hl=en"), undefined);
  });
  test("a project can be named by id or by address", () => {
    assert.equal(projectRef(` ${id} `), id);
    assert.equal(projectRef(`https://flow.google.com/project/${id}?hl=en`), id);
  });
  test("anything else is refused in plain words", () => {
    assert.throws(() => projectRef("My desk lamp ad"), /is not a Flow project/);
  });
});

describe("the queue runs one lane per Flow project", async () => {
  const { JobQueue } = await import("../dist/queue.js");
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const params = (flow_project, extra = {}) => ({ prompt: "p", type: "image", max_credits: 0, output_dir: "/tmp/x", file_stem: "scene-01", flow_project, ...extra });
  // A runner that records who ran when, and how many ran together.
  const recorder = (ms = 40) => {
    const log = { order: [], peak: 0, now: new Set() };
    const run = async (job) => {
      log.now.add(job.id);
      log.order.push(job.id);
      log.peak = Math.max(log.peak, log.now.size);
      await sleep(job.params.duration ?? ms);
      log.now.delete(job.id);
      if (job.params.prompt === "fail") throw new Error("nope");
      return [`${job.id}.png`];
    };
    return { log, run };
  };
  const settled = async (queue, ms = 4000) => {
    const end = Date.now() + ms;
    while (Date.now() < end && queue.list().some((j) => j.status === "queued" || j.status === "running")) await sleep(10);
    assert.ok(!queue.list().some((j) => j.status === "queued" || j.status === "running"), "queue did not finish in time");
  };
  const fast = { pauseMs: [0, 0], staggerMs: [0, 0], lane: (j) => j.params.flow_project ?? "" };

  test("different projects run at the same time", async () => {
    const { log, run } = recorder(80);
    const queue = new JobQueue(run, { ...fast, concurrency: 3 });
    for (const p of ["a", "b", "c"]) queue.add(params(p));
    await settled(queue);
    assert.equal(log.peak, 3);
  });

  test("jobs in one project run in order, never together", async () => {
    const { log, run } = recorder(30);
    const queue = new JobQueue(run, { ...fast, concurrency: 3 });
    const ids = [queue.add(params("a")), queue.add(params("a")), queue.add(params("a"))].map((j) => j.id);
    await settled(queue);
    assert.deepEqual(log.order, ids);
    assert.equal(log.peak, 1);
  });

  test("never more tabs at once than the setting allows", async () => {
    const { log, run } = recorder(40);
    const queue = new JobQueue(run, { ...fast, concurrency: 2 });
    for (const p of ["a", "b", "c", "d", "e"]) queue.add(params(p));
    await settled(queue);
    assert.equal(log.peak, 2);
    assert.equal(log.order.length, 5);
  });

  test("the setting is read afresh, so it can change while jobs wait", async () => {
    const { log, run } = recorder(60);
    let tabs = 1;
    const queue = new JobQueue(run, { ...fast, concurrency: () => tabs });
    for (const p of ["a", "b", "c", "d"]) queue.add(params(p));
    await sleep(20);
    assert.equal(log.peak, 1);
    tabs = 3;
    queue.kick();
    await settled(queue);
    assert.equal(log.peak, 3);
  });

  test("one at a time behaves as it always did: in order, with the pause between jobs", async () => {
    const { log, run } = recorder(10);
    const queue = new JobQueue(run, { concurrency: 1, pauseMs: [400, 400], staggerMs: [0, 0], lane: (j) => j.params.flow_project ?? "" });
    const started = Date.now();
    const ids = [queue.add(params("a")), queue.add(params("b")), queue.add(params("a"))].map((j) => j.id);
    await sleep(100);
    assert.match(queue.pausedReason ?? "", /^pacing: next generation in \d+s$/);
    await settled(queue);
    assert.deepEqual(log.order, ids);
    assert.equal(log.peak, 1);
    assert.ok(Date.now() - started >= 800, "two pauses of 400 ms between three jobs");
  });

  test("with several tabs the pause belongs to the tab that just worked", async () => {
    const { log, run } = recorder(10);
    const queue = new JobQueue(run, { concurrency: 2, pauseMs: [300, 300], staggerMs: [0, 0], lane: (j) => j.params.flow_project ?? "" });
    const a1 = queue.add(params("a"));
    const a2 = queue.add(params("a"));
    const b1 = queue.add(params("b"));
    await sleep(120);
    // b did not wait for a's pause; a's second job is still waiting for it.
    assert.equal(b1.status, "done");
    assert.equal(a1.status, "done");
    assert.equal(a2.status, "queued");
    await settled(queue);
    assert.equal(a2.status, "done");
  });

  test("starts are spaced out, never in the same instant", async () => {
    const starts = [];
    const ends = [];
    const queue = new JobQueue(async () => {
      starts.push(Date.now());
      await sleep(1000);
      ends.push(Date.now());
      return [];
    }, { concurrency: 3, pauseMs: [0, 0], staggerMs: [70, 70], lane: (j) => j.params.flow_project ?? "" });
    for (const p of ["a", "b", "c"]) queue.add(params(p));
    await settled(queue);
    assert.equal(starts.length, 3);
    assert.ok(starts[1] - starts[0] >= 60 && starts[2] - starts[1] >= 60, `gaps were ${starts[1] - starts[0]} and ${starts[2] - starts[1]} ms`);
    assert.ok(starts[2] < ends[0], "the third started while the first was still working");
  });

  test("jobs that share an exclusive key never overlap, even in different projects", async () => {
    const { log, run } = recorder(50);
    const queue = new JobQueue(run, { ...fast, concurrency: 3, exclusive: (j) => (j.params.agent_scenes ? "agent" : undefined) });
    const agentA = queue.add(params("a", { agent_scenes: ["x"] }));
    const agentB = queue.add(params("b", { agent_scenes: ["y"] }));
    const plain = queue.add(params("c"));
    await sleep(25);
    assert.equal(agentA.status, "running");
    assert.equal(agentB.status, "queued");
    assert.equal(plain.status, "running");
    await settled(queue);
    assert.equal(agentB.status, "done");
  });

  test("a chained scene waits for the scene it continues", async () => {
    const { log, run } = recorder(40);
    // Deliberately put in different lanes: the wait must hold without the lane's help.
    const queue = new JobQueue(run, { ...fast, concurrency: 3, waitsFor: (j) => [j.params.chain_from].filter(Boolean) });
    const first = queue.add(params("a"));
    const second = queue.add(params("b", { chain_from: first.id }));
    await sleep(15);
    assert.equal(second.status, "queued");
    await settled(queue);
    assert.deepEqual(log.order, [first.id, second.id]);
  });

  test("a hold keeps the queue off a tab until it is let go", async () => {
    const { log, run } = recorder(20);
    const queue = new JobQueue(run, { ...fast, concurrency: 3 });
    const release = queue.hold("a");
    const held = queue.add(params("a"));
    const free = queue.add(params("b"));
    await sleep(60);
    assert.equal(held.status, "queued");
    assert.equal(free.status, "done");
    assert.equal(queue.runningIn("a"), false);
    release();
    await settled(queue);
    assert.equal(held.status, "done");
  });

  test("a failed job does not stop its lane or the others", async () => {
    const { run } = recorder(15);
    const queue = new JobQueue(run, { ...fast, concurrency: 2 });
    const bad = queue.add(params("a", { prompt: "fail" }));
    const next = queue.add(params("a"));
    const other = queue.add(params("b"));
    await settled(queue);
    assert.equal(bad.status, "failed");
    assert.equal(bad.error, "nope");
    assert.equal(next.status, "done");
    assert.equal(other.status, "done");
  });

  test("cancel and retry still work", async () => {
    const { log, run } = recorder(30);
    const queue = new JobQueue(run, { ...fast, concurrency: 1 });
    const one = queue.add(params("a"));
    const two = queue.add(params("a"));
    queue.cancel(two.id);
    await settled(queue);
    assert.equal(two.status, "cancelled");
    assert.equal(log.order.length, 1);
    queue.retry(two.id);
    await settled(queue);
    assert.equal(two.status, "done");
    assert.equal(one.status, "done");
  });

  test("with no options it is the old single queue", async () => {
    const { log, run } = recorder(10);
    const queue = new JobQueue(run, { pauseMs: [0, 0], staggerMs: [0, 0] });
    const ids = [queue.add(params("a")), queue.add(params("b")), queue.add(params(undefined))].map((j) => j.id);
    await settled(queue);
    assert.deepEqual(log.order, ids);
    assert.equal(log.peak, 1);
    assert.equal(queue.concurrency, 1);
  });
});

describe("downloads from several tabs", async () => {
  const { pickDownload, sameDownloadName } = await import("../dist/flow.js");
  const dir = "/home/x/.flow-mcp/downloads";
  const sys = "/home/x/Downloads";
  const mine = { guid: "11111111-aaaa-bbbb-cccc-000000000001", name: "Fox in snow.mp4" };
  const theirs = "22222222-aaaa-bbbb-cccc-000000000002";
  const foreign = (g) => g === theirs;

  test("a tab takes the file Chrome announced for it, not the other tab's", () => {
    const files = [{ dir, name: theirs }, { dir, name: mine.guid }];
    assert.deepEqual(pickDownload(files, [mine], foreign, false), [{ dir, name: mine.guid }]);
  });
  test("while its own file has not arrived it takes nothing that is another tab's", () => {
    assert.deepEqual(pickDownload([{ dir, name: theirs }], [mine], foreign, false), []);
  });
  test("an unannounced file is taken only when no other unannounced download overlapped", () => {
    const stray = [{ dir, name: "33333333-aaaa-bbbb-cccc-000000000003" }];
    assert.deepEqual(pickDownload(stray, [], foreign, true), stray);
    assert.deepEqual(pickDownload(stray, [], foreign, false), []);
  });
  test("a file that fell back to ~/Downloads is matched by the name Chrome announced", () => {
    const fell = [{ dir: sys, name: "Fox in snow (1).mp4" }, { dir: sys, name: "holiday.zip" }];
    assert.deepEqual(pickDownload(fell, [mine], foreign, false), [fell[0]]);
  });
  test("names match with or without Chrome's (1)", () => {
    assert.equal(sameDownloadName("Fox in snow.mp4", "Fox in snow.mp4"), true);
    assert.equal(sameDownloadName("Fox in snow (2).mp4", "Fox in snow.mp4"), true);
    assert.equal(sameDownloadName("Fox in snow.zip", "Fox in snow.mp4"), false);
    assert.equal(sameDownloadName("other.mp4", "Fox in snow.mp4"), false);
  });
});

describe("project tabs in the tools' inputs", () => {
  test("flow_project is accepted where a call drives a project", () => {
    const id = "0a1b2c3d-1111-2222-3333-444455556666";
    for (const [shape, rest] of [
      ["generate", { project: "p", scenes: [{ prompt: "a" }] }],
      ["edit", { project: "p", asset: "clip", prompt: "x", acknowledge_cost: true }],
      ["extend", { project: "p", asset: "clip", prompt: "x" }],
      ["agent", { project: "p", scenes: ["a"] }],
      ["assets", {}],
      ["characters", {}],
    ]) {
      assert.equal(z.object(shapes[shape]).parse({ ...rest, flow_project: id }).flow_project, id, shape);
    }
  });
  test("the tab setting takes 1 to 8", () => {
    assert.equal(z.object(shapes.parallel).parse({ max_tabs: 4 }).max_tabs, 4);
    assert.equal(z.object(shapes.parallel).parse({}).max_tabs, undefined);
    assert.throws(() => z.object(shapes.parallel).parse({ max_tabs: 0 }));
    assert.throws(() => z.object(shapes.parallel).parse({ max_tabs: 9 }));
  });
  test("a project that is not one is refused before anything is queued", async () => {
    const core = new LocalCore();
    await assert.rejects(core.generate({ project: "unit", scenes: [{ type: "image", prompt: "a", retries: 1 }], flow_project: "my lamp ad" }), /is not a Flow project/);
  });
  test("the saved tab setting is kept and read back", async () => {
    const core = new LocalCore();
    assert.equal((await core.parallel({})).max_tabs, 3);
    assert.equal((await core.parallel({ max_tabs: 5 })).max_tabs, 5);
    assert.equal((await new LocalCore().parallel({})).max_tabs, 5);
    assert.equal((await core.parallel({ max_tabs: 1 })).max_tabs, 1);
  });
});
