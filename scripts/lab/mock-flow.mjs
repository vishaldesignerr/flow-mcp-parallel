// A stand-in for Google Flow, for testing flow-mcp's own machinery (tabs, queue, downloads) without Flow or credits.
// It is NOT Flow: it only mimics the parts of the classic layout that src/flow.ts drives for a plain generation, as
// CLAUDE.md maps them. Use it with scripts/lab/parallel-lab.mjs, which points a throwaway Chrome at it in place of
// flow.google.com. Nothing here proves anything about the real site.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:https";

const projects = new Map(); // id -> { title, tiles: [] }
const project = (id) => {
  if (!projects.has(id)) projects.set(id, { title: `Project ${id.slice(0, 4)}`, tiles: [], credits: 1000 });
  return projects.get(id);
};
const body = (req) =>
  new Promise((ok) => {
    let s = "";
    req.on("data", (c) => (s += c));
    req.on("end", () => ok(s ? JSON.parse(s) : {}));
  });

// Rendering speed of the pretend models, ms.
const SPEED = { image: Number(process.env.MOCK_IMAGE_MS ?? 2500), video: Number(process.env.MOCK_VIDEO_MS ?? 7000) };

function tileView(t) {
  const age = Date.now() - t.born;
  const pct = Math.min(100, Math.floor((age / t.ms) * 100));
  const done = age >= t.ms;
  // A video tile is titled with the prompt for its first moments, then with a short title of Flow's own.
  const title = t.renamed ?? (t.kind === "video" && age < 900 ? t.prompt : t.auto);
  return { id: t.id, kind: t.kind, title, done, pct, failed: Boolean(t.failed) };
}

const page = readFileSync(new URL("./mock-flow.html", import.meta.url), "utf8");
const html = (res, text) => {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  res.end(text);
};
const json = (res, data) => {
  res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(data));
};

export function startMockFlow({ port, key, cert }) {
  const server = createServer({ key, cert }, async (req, res) => {
    const url = new URL(req.url, "https://flow.google.com");
    const inProject = url.pathname.match(/^\/project\/([0-9a-f-]{36})(\/edit\/([0-9a-f-]{36}))?$/);
    if (req.method === "GET" && (url.pathname === "/" || inProject)) return html(res, page);
    const api = url.pathname.match(/^\/mock\/(\w+)\/([0-9a-f-]{36})$/);
    if (api) {
      const [, what, id] = api;
      const p = project(id);
      if (what === "state") return json(res, { title: p.title, credits: p.credits, tiles: p.tiles.map(tileView) });
      const a = await body(req);
      if (what === "title") {
        p.title = a.title;
        return json(res, {});
      }
      if (what === "generate") {
        const made = [];
        for (let v = 0; v < (a.variants ?? 1); v++) {
          const t = { id: randomUUID(), kind: a.kind, prompt: a.prompt, auto: a.prompt.split(/\s+/).slice(0, 4).join(" "), born: Date.now(), ms: SPEED[a.kind] * (0.8 + Math.random() * 0.4), settings: a };
          p.tiles.unshift(t);
          made.push(t.id);
        }
        p.credits -= a.cost ?? 0;
        return json(res, { made });
      }
      if (what === "rename") {
        const t = p.tiles.find((x) => x.id === a.id);
        if (t) t.renamed = a.title;
        return json(res, {});
      }
      if (what === "trash") {
        p.tiles = p.tiles.filter((x) => x.id !== a.id);
        return json(res, {});
      }
    }
    if (req.method === "POST" && url.pathname === "/mock/new") {
      const id = randomUUID();
      project(id);
      return json(res, { id });
    }
    const media = url.pathname.match(/^\/mock\/media\/([0-9a-f-]{36})\/([0-9a-f-]{36})$/);
    if (media) {
      const p = project(media[1]);
      const t = p.tiles.find((x) => x.id === media[2]);
      if (!t) return void res.writeHead(404).end();
      // The first bytes say what the file is (the driver sniffs them); the rest says whose it is, for the lab to check.
      const head = t.kind === "image" ? Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]) : Buffer.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
      const tag = Buffer.from(JSON.stringify({ project: media[1], media: t.id, prompt: t.prompt, title: t.renamed ?? t.auto, quality: url.searchParams.get("q") }));
      const wait = Number(url.searchParams.get("q") === "upscaled" ? (process.env.MOCK_UPSCALE_MS ?? 4000) : 150);
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/octet-stream", "content-disposition": `attachment; filename="${(t.renamed ?? t.auto).replace(/[^\w .-]+/g, "_")}.${t.kind === "image" ? "png" : "mp4"}"` });
        res.end(Buffer.concat([head, tag]));
      }, wait);
      return;
    }
    res.writeHead(404).end();
  });
  return new Promise((ok) => server.listen(port, "127.0.0.1", () => ok({ server, projects })));
}
