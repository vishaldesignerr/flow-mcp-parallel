import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";

export const FLOW_URL = "https://flow.google.com/";
// Flow's buttons are found by their English names ("Start generation", "Download"...), so Flow has to show in English
// whatever language the Google account uses. `hl=en` on the address does that: `hl=es` turned every label Spanish on
// an English account (2026-10-13), the choice holds through Flow's in-app navigation, and the browser's own language
// changes nothing. It only lasts until the next full page load, so every load adds it and ensureEnglish re-checks.
export const inEnglish = (url: string): string => {
  const u = new URL(url);
  u.searchParams.set("hl", "en");
  return u.toString();
};
const FLOW_HOSTS = /^https:\/\/(flow\.google\.com|labs\.google\/fx)/;
export const HOME_DIR = process.env.FLOW_MCP_HOME ?? join(homedir(), ".flow-mcp");
export const PROFILE_DIR = join(HOME_DIR, "chrome-profile");
export const CDP_PORT = Number(process.env.FLOW_MCP_CDP_PORT ?? 9333);
const CDP_URL = `http://127.0.0.1:${CDP_PORT}`;

const CHROME_PATHS = [
  process.env.FLOW_MCP_CHROME,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  // Windows also installs Chrome here: 32-bit builds, and per-user installs made without admin rights.
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  process.env.LOCALAPPDATA ? `${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe` : undefined,
].filter((p): p is string => Boolean(p));

let browser: Browser | null = null;

async function cdpUp(): Promise<boolean> {
  try {
    const res = await fetch(`${CDP_URL}/json/version`, { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
}

// Real Chrome with a dedicated profile: Google sign-in works normally and the
// session persists, while the user's everyday profile is never touched.
export function chromeExecutable(): string {
  const chromePath = CHROME_PATHS.find((p) => existsSync(p));
  if (!chromePath) throw new Error("Google Chrome not found. Set FLOW_MCP_CHROME to the Chrome executable path.");
  return chromePath;
}

async function launchChrome(): Promise<void> {
  const chromePath = chromeExecutable();
  mkdirSync(PROFILE_DIR, { recursive: true });
  const child = spawn(
    chromePath,
    [
      `--user-data-dir=${PROFILE_DIR}`,
      `--remote-debugging-port=${CDP_PORT}`,
      "--no-first-run",
      "--no-default-browser-check",
      inEnglish(FLOW_URL),
    ],
    { detached: true, stdio: "ignore" },
  );
  child.unref();
  for (let i = 0; i < 40; i++) {
    if (await cdpUp()) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Chrome started but CDP port ${CDP_PORT} never came up.`);
}

// Several jobs can ask for the browser in the same instant (one tab per project, 2026-12-28); they share one connection
// attempt instead of each launching Chrome.
let connecting: Promise<Browser> | null = null;
export async function getBrowser(): Promise<Browser> {
  if (browser?.isConnected()) return browser;
  connecting ??= connect().finally(() => {
    connecting = null;
  });
  return connecting;
}

async function connect(): Promise<Browser> {
  if (!(await cdpUp())) await launchChrome();
  try {
    browser = await chromium.connectOverCDP(CDP_URL);
  } catch (e) {
    // On a Mac, Chrome keeps running after its last window is closed, and a new CDP connection then fails with
    // "Browser context management is not supported" (seen 2026-12-07 when the Flow window had no tabs left).
    // Opening one tab through DevTools' own endpoint brings a window back; then connect again.
    if (!/context management is not supported/i.test(String(e))) throw e;
    await fetch(`${CDP_URL}/json/new?${inEnglish(FLOW_URL)}`, { method: "PUT" }).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 2500));
    browser = await chromium.connectOverCDP(CDP_URL);
  }
  return browser;
}

async function flowContext(): Promise<BrowserContext> {
  const b = await getBrowser();
  const context = b.contexts()[0];
  if (!context) throw new Error("Chrome has no browser context; restart the Flow Chrome window.");
  return context;
}

// ---- One tab per Flow project (2026-12-28) -----------------------------------------------------------------------
// The user works on several projects at once by hand, one Chrome tab each, and wanted the tools to do the same. A job
// is tied to its project's tab for as long as it runs: everything in flow.ts asks getFlowPage() for "the" page, and
// inside withFlowPage that is the job's own tab, so two jobs in two tabs never see each other's grid, composer or
// pointer. Checked in a real Chrome (159) through this same CDP connection: with Playwright attached, tabs that are not
// in front stay fully live (visibilityState "visible", 60 fps, timers unthrottled) and take pointer moves and clicks
// at the same time as the front tab, so nothing is ever brought to the front.
const scoped = new AsyncLocalStorage<Page>();
export const withFlowPage = <T>(page: Page, work: () => Promise<T>): Promise<T> => scoped.run(page, work);

const PROJECT_ID = /\/project\/([0-9a-f-]{36})(?![0-9a-f-])/i;
export const projectIdOf = (url: string): string | undefined => url.match(PROJECT_ID)?.[1].toLowerCase();

// A project named by its id or by any address inside it (the grid, an edit view, with or without ?hl=en).
export function projectRef(ref: string): string {
  const text = ref.trim();
  const id = /^[0-9a-f-]{36}$/i.test(text) ? text.toLowerCase() : projectIdOf(text);
  if (!id) {
    throw new Error(
      `"${ref}" is not a Flow project. Pass the project's id or its address (https://flow.google.com/project/<id>): flow_status lists the open ones under "tabs", and flow_new_project returns it.`,
    );
  }
  return id;
}

// Tabs are opened one at a time, so two jobs for one project that start together share a tab instead of opening two.
let opening: Promise<unknown> = Promise.resolve();
const oneAtATime = <T>(work: () => Promise<T>): Promise<T> => {
  const next = opening.then(work, work);
  opening = next.catch(() => {});
  return next;
};

// Every Flow tab in the Flow Chrome, in the order Chrome reports them.
export async function flowTabs(): Promise<Page[]> {
  return (await flowContext()).pages().filter((p) => !p.isClosed() && FLOW_HOSTS.test(p.url()));
}

// The tab used when no project is named. It is chosen once - the first Flow tab that has a project open, else the first
// Flow tab, which is what "the Flow tab" always was when there was only one - and then stays the default for as long
// as it is open, wherever it goes: through Flow's home page to a new project, into an edit view and back. Picking
// afresh every time would hand "the default" to whichever other tab happened to be first while this one was between
// projects.
let defaultTab: Page | undefined;
export async function defaultFlowPage(): Promise<Page> {
  const context = await flowContext();
  // FLOW_MCP_TAB (part of an address) makes a test copy drive its own tab and never the shared Flow window.
  const only = process.env.FLOW_MCP_TAB;
  const usable = (p: Page) => !p.isClosed() && FLOW_HOSTS.test(p.url()) && (!only || p.url().includes(only));
  const find = () => {
    if (defaultTab && usable(defaultTab) && context.pages().includes(defaultTab)) return defaultTab;
    const tabs = context.pages().filter(usable);
    return (defaultTab = tabs.find((p) => projectIdOf(p.url())) ?? tabs[0]);
  };
  const existing = find();
  if (only && !existing) throw new Error(`No Flow tab whose address contains "${only}" (FLOW_MCP_TAB).`);
  if (existing) {
    await ensureEnglish(existing);
    return existing;
  }
  // No Flow tab at all: open one. One at a time, so two callers in the same instant end up sharing it.
  const page = await oneAtATime(async () => {
    const meanwhile = find();
    if (meanwhile) return meanwhile;
    const fresh = await context.newPage();
    await fresh.goto(inEnglish(FLOW_URL), { waitUntil: "domcontentloaded" });
    return (defaultTab = fresh);
  });
  await ensureEnglish(page);
  return page;
}

export async function getFlowPage(): Promise<Page> {
  const mine = scoped.getStore();
  if (!mine) return defaultFlowPage();
  // Never fall back to another tab: it would be another project.
  if (mine.isClosed()) throw new Error("The Flow tab this job was working in has been closed. Nothing more was done; check the project in Flow before running it again.");
  await ensureEnglish(mine);
  return mine;
}

// A new tab that does not come to the front or take the keyboard from whatever the user is doing (Target.createTarget
// with background: true; Playwright's newPage() activates the tab). The tab is recognised by the target id Chrome
// returns, never as "whatever page appeared next": that could be a tab the user opened in the same moment. Falls back
// to newPage() if Chrome refuses or the tab never shows.
async function openTab(context: BrowserContext, url: string): Promise<Page> {
  const seen = new Set(context.pages());
  const chrome = await context.browser()!.newBrowserCDPSession().catch(() => undefined);
  if (chrome) {
    try {
      const { targetId } = await chrome.send("Target.createTarget", { url, background: true });
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        for (const page of context.pages()) {
          if (seen.has(page) || page.isClosed()) continue;
          const session = await context.newCDPSession(page).catch(() => undefined);
          const info = session ? await session.send("Target.getTargetInfo").catch(() => undefined) : undefined;
          await session?.detach().catch(() => {});
          if (!info) continue; // not ready to say; ask again on the next round
          seen.add(page);
          if (info.targetInfo.targetId !== targetId) continue;
          // The tab can be handed over while it still shows the blank page it starts on, so wait for a real address.
          await page.waitForURL(/^https?:/, { waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => {});
          return page;
        }
        await new Promise((r) => setTimeout(r, 200));
      }
      // Chrome made the tab but it never showed up here: close it rather than leave a stray behind.
      await chrome.send("Target.closeTarget", { targetId }).catch(() => {});
    } catch {
      // fall through to the ordinary way
    } finally {
      await chrome.detach().catch(() => {});
    }
  }
  const page = await context.newPage();
  await page.goto(url, { waitUntil: "domcontentloaded" });
  return page;
}

// A new tab on Flow's home page, for making a project without taking over a tab that already holds one.
export async function newFlowTab(): Promise<Page> {
  const page = await oneAtATime(async () => openTab(await flowContext(), inEnglish(FLOW_URL)));
  await ensureEnglish(page);
  return page;
}

// The tab that has this project open, opening one if none does. With no id: the default tab.
export async function pageForProject(id?: string): Promise<Page> {
  if (!id) return defaultFlowPage();
  const page = await oneAtATime(async () => {
    const tabs = await flowTabs();
    const have = tabs.find((p) => projectIdOf(p.url()) === id);
    if (have) return have;
    // The same address as the project tabs already open, up to "/project/" (flow.google.com today).
    const sample = tabs.map((p) => p.url()).find((u) => projectIdOf(u));
    const base = sample ? sample.slice(0, sample.toLowerCase().indexOf("/project/")) : FLOW_URL.replace(/\/$/, "");
    const opened = await openTab(await flowContext(), inEnglish(`${base}/project/${id}`));
    if (projectIdOf(opened.url()) !== id) {
      const went = opened.url();
      // The only tab these tools ever close: one they opened a moment ago that is not the project after all.
      await opened.close().catch(() => {});
      throw new Error(
        `Flow did not open project ${id} (it went to ${went}). Check the id with flow_status, and that the Flow Chrome is signed in to the account that owns the project.`,
      );
    }
    return opened;
  });
  await ensureEnglish(page);
  return page;
}

// Reloads Flow in English when it is showing in another language (a page the user opened by hand, or Flow redirecting
// to an address without hl). Sign-in pages are left alone.
export async function ensureEnglish(page: Page): Promise<void> {
  if (!/^https:\/\/flow\.google\.com\//.test(page.url())) return;
  const lang = () => page.evaluate(() => document.documentElement.lang).catch(() => "");
  const now = await lang();
  if (!now || /^en\b/i.test(now)) return;
  await page.goto(inEnglish(page.url()), { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => document.documentElement.lang, null, { timeout: 15_000 }).catch(() => {});
  const after = await lang();
  if (after && !/^en\b/i.test(after)) {
    throw new Error(
      `Flow is showing in "${after}" and would not switch to English. flow-mcp finds Flow's buttons by their English names. ` +
        `Add ?hl=en to the end of Flow's address in the Flow Chrome window, or set your Google account's language to English (myaccount.google.com/language).`,
    );
  }
}
