import { randomUUID } from "node:crypto";

export type JobStatus = "queued" | "running" | "done" | "failed" | "cancelled";

export interface SceneParams {
  prompt: string;
  type: "video" | "image";
  max_credits: number;
  duration?: number;
  resolution?: "360p" | "720p";
  model?: string;
  aspect_ratio?: string;
  variants?: number;
  first_frame?: string;
  first_frame_at?: number;
  last_frame?: string;
  reference_images?: string[];
  chain_from?: string;
  reference_from?: string;
  edit_asset?: string;
  // Title of a video in the Flow project to lengthen with Flow's Extend; `duration` is the seconds to add (3-10).
  extend_asset?: string;
  agent_scenes?: string[];
  // The scene number each agent scene is saved as. A retry of scenes 7 and 12 keeps scene-07 and scene-12; without it
  // the numbers run on from file_stem.
  agent_numbers?: number[];
  // Reference images for an agent batch: attached once as ingredients in the agent composer (absolute paths, uploaded
  // once, or "asset:<title>"), with a short name each, plus which of them every scene uses (names, per scene).
  agent_refs?: { image: string; name: string; kind?: "character" | "place" | "object" }[];
  agent_scene_refs?: string[][];
  // Flow asset names of agent_refs after upload, so a retry round re-attaches without uploading again.
  agent_ref_assets?: string[];
  continue_from?: string;
  // The look for an earlier take of this continuation could not be made when the job was queued (its tab was working),
  // so it is made when the job starts.
  continue_guard?: boolean;
  attach?: string[];
  continue_mode?: "exact" | "likeness";
  retries?: number;
  download_quality?: "original" | "upscaled";
  // The Flow project (its id) this job belongs to. Each project has its own Chrome tab and its own lane in the queue;
  // jobs in different projects run at the same time.
  flow_project?: string;
  output_dir: string;
  file_stem: string;
}

export interface Job {
  id: string;
  status: JobStatus;
  params: SceneParams;
  files: string[];
  attempts: number;
  credits?: number;
  progress?: string;
  note?: string;
  error?: string;
  // Scene numbers a batch still could not make after all its own retries; flow_retry redoes just these.
  failed_scenes?: number[];
  // The lane (Flow project id, "" for the default tab) the job ran or will run in.
  lane?: string;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
}

export type JobRunner = (job: Job) => Promise<string[]>;

// Flow is driven like a careful person would. Until 2026-12-28 that meant one generation at a time, with a randomised
// pause between them. The user works on several Flow projects at once by hand, one Chrome tab each, so the queue now
// does the same: every Flow project is a LANE. Inside a lane nothing changes - jobs run one at a time, in order, with
// the same 25-70 s pause between them, which is what keeps "the new tile is mine" true in that project's grid. Lanes
// run side by side, up to `concurrency` tabs at once, and two jobs never start in the same instant: a person switching
// tabs takes a few seconds, so starts are spaced by a short random gap.
const seconds = (name: string, fallback: number) => Number(process.env[name] ?? fallback) * 1000;
const PAUSE_MS: [number, number] = [seconds("FLOW_MCP_PAUSE_MIN_S", 25), seconds("FLOW_MCP_PAUSE_MAX_S", 70)];
const STAGGER_MS: [number, number] = [seconds("FLOW_MCP_STAGGER_MIN_S", 6), seconds("FLOW_MCP_STAGGER_MAX_S", 15)];
export const MAX_PARALLEL = 8;
export const DEFAULT_PARALLEL = 3;

export interface QueueOptions {
  // How many jobs (tabs) may run at once. 1 is the old behaviour exactly. A function is asked afresh on every pass.
  concurrency?: number | (() => number);
  // Pause between two jobs in the same lane, and the gap between any two starts: [min, max] in ms.
  pauseMs?: [number, number];
  staggerMs?: [number, number];
  // Which lane a job runs in. Jobs in one lane run in queue order, one at a time. Default: one lane for everything.
  lane?: (job: Job) => string | Promise<string>;
  // Jobs that share a key never run together, whatever their lanes.
  exclusive?: (job: Job) => string | undefined;
  // Ids of jobs that must have finished before this one starts.
  waitsFor?: (job: Job) => string[];
}

const between = ([min, max]: [number, number]) => min + Math.random() * Math.max(0, max - min);

export class JobQueue {
  private jobs = new Map<string, Job>();
  private running = new Map<string, { lane: string; key?: string }>();
  private held = new Map<string, number>();
  private laneReadyAt = new Map<string, number>();
  private nextStartAt = 0;
  private wakeAt = 0;
  private timer: NodeJS.Timeout | undefined;
  private pumping = false;
  private again = false;

  constructor(
    private runner: JobRunner,
    private options: QueueOptions = {},
  ) {}

  get concurrency(): number {
    const c = this.options.concurrency;
    const n = Math.floor(typeof c === "function" ? c() : (c ?? 1));
    return Math.min(MAX_PARALLEL, Math.max(1, Number.isFinite(n) ? n : 1));
  }

  add(params: SceneParams): Job {
    const job: Job = {
      id: randomUUID().slice(0, 8),
      status: "queued",
      params,
      files: [],
      attempts: 0,
      createdAt: new Date().toISOString(),
    };
    this.jobs.set(job.id, job);
    this.kick();
    return job;
  }

  get busy(): boolean {
    return this.running.size > 0;
  }

  // True while a job is driving this lane's tab.
  runningIn(lane: string): boolean {
    for (const r of this.running.values()) if (r.lane === lane) return true;
    return false;
  }

  // Keeps the queue from starting anything in a lane while something else drives its tab (listing assets, a download,
  // a character). Before this a job could start on the tab in the middle of such a call, during the pacing pause.
  hold(lane: string): () => void {
    this.held.set(lane, (this.held.get(lane) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.held.get(lane) ?? 1) - 1;
      if (left > 0) this.held.set(lane, left);
      else this.held.delete(lane);
      this.kick();
    };
  }

  // What flow_status and flow_wait show while queued jobs are only waiting for the clock.
  get pausedReason(): string | null {
    const left = this.wakeAt - Date.now();
    if (left <= 0 || !this.list().some((j) => j.status === "queued")) return null;
    return `pacing: next generation in ${Math.ceil(left / 1000)}s`;
  }

  get(id: string): Job | undefined {
    return this.jobs.get(id);
  }

  list(): Job[] {
    return [...this.jobs.values()];
  }

  // Puts a failed or cancelled job back in line with the same settings and file name.
  retry(id: string): Job | undefined {
    const job = this.jobs.get(id);
    if (job && (job.status === "failed" || job.status === "cancelled")) {
      job.status = "queued";
      job.error = undefined;
      job.finishedAt = undefined;
      this.kick();
    }
    return job;
  }

  cancel(id: string): Job | undefined {
    const job = this.jobs.get(id);
    if (job && job.status === "queued") {
      job.status = "cancelled";
      job.finishedAt = new Date().toISOString();
      this.kick();
    }
    return job;
  }

  // Looks again for something to start: after a job is added or ends, a hold is let go, or the setting changes.
  kick(): void {
    // Nothing in here is expected to throw, but a rejection nobody is waiting for would take the whole server down.
    this.pump().catch((err) => console.error("[flow-mcp] queue:", err));
  }

  private async pump(): Promise<void> {
    if (this.pumping) {
      this.again = true;
      return;
    }
    this.pumping = true;
    try {
      do {
        this.again = false;
        await this.pass();
      } while (this.again);
    } finally {
      this.pumping = false;
    }
  }

  private async laneOf(job: Job): Promise<string> {
    try {
      return (await this.options.lane?.(job)) ?? "";
    } catch {
      return "";
    }
  }

  private async pass(): Promise<void> {
    // The first queued job of every lane, in queue order: only that one may start, so a lane never runs out of order.
    const heads = new Map<string, Job>();
    for (const job of this.list()) {
      if (job.status !== "queued") continue;
      const lane = await this.laneOf(job);
      job.lane = lane;
      if (!heads.has(lane)) heads.set(lane, job);
    }
    const limit = this.concurrency;
    let wake = 0;
    const later = (at: number) => {
      wake = wake ? Math.min(wake, at) : at;
    };
    for (const [lane, job] of heads) {
      if (job.status !== "queued") continue; // cancelled while the lanes were being worked out
      if (this.running.size >= limit) break;
      if (this.runningIn(lane) || this.held.has(lane)) continue;
      const waiting = (this.options.waitsFor?.(job) ?? []).some((id) => {
        const before = this.jobs.get(id);
        return before && (before.status === "queued" || before.status === "running");
      });
      if (waiting) continue;
      const key = this.options.exclusive?.(job);
      if (key && [...this.running.values()].some((r) => r.key === key)) continue;
      const readyAt = Math.max(this.laneReadyAt.get(lane) ?? 0, this.nextStartAt);
      if (readyAt > Date.now()) {
        later(readyAt);
        continue;
      }
      // The gap between two starts only means something when there is more than one tab to start in.
      if (limit > 1) this.nextStartAt = Date.now() + between(this.options.staggerMs ?? STAGGER_MS);
      this.run(job, lane, key).catch((err) => console.error("[flow-mcp] queue:", err));
    }
    this.wakeAt = wake;
    clearTimeout(this.timer);
    if (wake) {
      this.timer = setTimeout(() => this.kick(), Math.max(0, wake - Date.now()) + 5);
      this.timer.unref?.();
    }
  }

  private async run(job: Job, lane: string, key: string | undefined): Promise<void> {
    this.running.set(job.id, { lane, key });
    job.status = "running";
    job.attempts++;
    job.startedAt = new Date().toISOString();
    try {
      job.files = await this.runner(job);
      job.status = "done";
      job.error = undefined;
    } catch (err) {
      job.error = err instanceof Error ? err.message : String(err);
      // Failed tiles are already retried inside Flow (its own Retry button); only an agent that produced nothing
      // is re-queued here. Timeouts are never retried automatically: they may still have spent credits.
      const retryable = /agent finished without creating/i.test(job.error);
      job.status = retryable && job.attempts <= (job.params.retries ?? 1) ? "queued" : "failed";
    }
    job.finishedAt = new Date().toISOString();
    this.running.delete(job.id);
    // The pause belongs to the tab that just worked. With one job at a time there is only one pair of hands, so it
    // holds everything back, exactly as before.
    const until = Date.now() + between(this.options.pauseMs ?? PAUSE_MS);
    this.laneReadyAt.set(lane, until);
    if (this.concurrency === 1) this.nextStartAt = Math.max(this.nextStartAt, until);
    this.kick();
  }
}
