import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { Page } from "playwright-core";
import { z } from "zod";
import { assemble, voiceTrack } from "./assemble.js";
import { GEMINI_VOICES, geminiKey, saveGeminiKey, speakWithGemini } from "./gemini.js";
import { KOKORO_DEFAULT_VOICE, KOKORO_MB, KOKORO_VOICES, kokoroReady, speakWithKokoro } from "./kokoro.js";
import { extractFirstFrame, extractFrameAt, extractLastFrame } from "./chain.js";
import { burnCaptions, captionedName, captionSetup, previewCaptions, transcribe } from "./captions.js";
import { presenter } from "./presenter.js";
import { HOME_DIR, defaultFlowPage, newFlowTab, pageForProject, projectIdOf, projectRef, withFlowPage } from "./chrome.js";
import { CLASSIC_ASPECTS, IMAGE_ASPECTS, alongside, characterLook, createCharacter, createProject, downloadAsset, downloadCollection, trashAsset, editCharacter, getFlowState, listAssets, listTabs, forgetCharacter, listCharacters, rememberCharacter, runAgentBatch, runContinue, runEdit, runExtend, runGeneration } from "./flow.js";
import { DEFAULT_PARALLEL, JobQueue, MAX_PARALLEL, type Job } from "./queue.js";
import { BIN, COMPUTER, moveToBin } from "./platform.js";
import { TECHNIQUES, techniqueById } from "./techniques.js";

export const OUTPUT_ROOT = process.env.FLOW_MCP_OUTPUT ?? join(homedir(), "flow-mcp-out");
const words = (s: string) => s.split(/[^a-z0-9]+/i).filter((w) => w.length > 3).map((w) => w.toLowerCase());

export const projectDir = (project: string) => resolve(OUTPUT_ROOT, project.replace(/[^\w.-]+/g, "_"));

const sceneSchema = z.object({
  prompt: z.string().min(1).describe("Full English prompt for one clip: action, shot and camera move, location, style, light, sound."),
  type: z.enum(["video", "image"]).default("video"),
  model: z
    .string()
    .optional()
    .describe("Model label as shown in Flow, e.g. 'Omni 1.2 Flash' (Flow's default video model since 2026-11-21), 'Veo 3.1 - Lite', 'Nano Banana Pro'. Images default to the newest Nano Banana (Nano Banana 3 since 2026-12-08); video omitted keeps Flow's current model."),
  aspect_ratio: z.enum(IMAGE_ASPECTS).optional().describe("Images: 21:9, 16:9, 4:3, 3:2, 5:4, 4:1, 8:1, 9:16, 3:4, 2:3, 4:5, 1:4, 1:8 or 1:1 (all but 16:9, 9:16, 4:3, 3:4 and 1:1 need Nano Banana 3, the default, or 2.1). Video: 16:9 or 9:16 only."),
  duration: z.number().int().min(3).max(15).optional().describe("Video length in seconds. Omni 1.2 Flash: any whole second from 3 to 15. Veo 3.1 - Lite: 4, 6 or 8 (8 when left out)."),
  resolution: z.enum(["360p", "720p"]).optional().describe("Video resolution. Omni models only."),
  max_credits: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("Safety cap: the scene is skipped (nothing spent) if Flow quotes more credits than this. Default: the call's max_credits, else 25."),
  variants: z.number().int().min(1).max(4).optional().describe("Outputs per prompt (each one spends credits). Default 1."),
  first_frame: z
    .string()
    .optional()
    .describe("First frame: absolute image path, 'asset:<title>' for an image already in the Flow project, or the absolute path of a finished clip (.mp4) to start exactly on its last frame - chain_previous across separate calls."),
  first_frame_at: z
    .number()
    .min(0)
    .optional()
    .describe("When first_frame is a clip: start from the frame at this second instead of its last frame, e.g. right where the speech ends, so dead time at the end of a take is skipped. Cut that clip at the same second in flow_assemble's `trims` and the join stays invisible."),
  last_frame: z
    .string()
    .optional()
    .describe("Last frame: absolute image path, 'asset:<title>', or the absolute path of a finished clip (.mp4) to end exactly where that clip begins. With first_frame set to the clip before, this redoes a middle clip and keeps both cuts invisible."),
  reference_images: z
    .array(z.string())
    .max(3)
    .optional()
    .describe(
      "Reference media: absolute image paths, or 'asset:<title>' for media or characters already in the Flow project. Flow's COMPOSER takes references OR first/last frames on a video scene, never both, so with frames set these are skipped and the job says so. Flow itself can do both via agent mode (save the last frame, Animate it, then add the character).",
    ),
  download_quality: z.enum(["original", "upscaled"]).optional().describe("'upscaled' fetches 1080p video / 2K image (free, slower). Default original."),
  retries: z.number().int().min(0).max(3).default(1).describe("Automatic retries when Flow itself reports the generation failed."),
  technique: z.string().optional().describe("Id from flow_techniques (e.g. 'orbit-360'); its exact phrase is appended to the prompt. One per scene."),
  on_screen_text: z
    .boolean()
    .optional()
    .describe("Video only: true when words SHOULD appear in the picture (a sign, a title card). By default every video prompt forbids subtitles and on-screen text, because Omni otherwise burns in its own garbled captions."),
  outfit: z
    .string()
    .max(300)
    .optional()
    .describe("What a referenced character wears in this scene when it differs from their saved look, e.g. 'a plain cream crewneck sweatshirt'. The character lock then keeps face, hair and build but takes the clothes from here."),
  reference_previous: z
    .boolean()
    .optional()
    .describe("Use the previous scene's finished image as an extra reference, so this scene inherits its exact drawing of the characters, style and palette. Best way to keep a set of stills on-model."),
  chain_previous: z
    .boolean()
    .optional()
    .describe("Continue the previous scene in this call: its last frame becomes this scene's first frame. Not valid on the first scene or together with first_frame."),
});

// Which Flow project a call works in. Each project has its own Chrome tab, and different projects run side by side.
const flowProject = z
  .string()
  .min(1)
  .optional()
  .describe(
    "The Flow project to work in, when several are open: its id or address, as listed under `tabs` by flow_status or returned by flow_new_project. Each project has its own tab, and jobs in different projects run at the same time. Default: the project in the default Flow tab.",
  );

// Raw shapes double as MCP input schemas and, wrapped in z.object, as HTTP body validators.
const captionFields = {
  video: z.string().min(1).describe("Absolute path of the video to caption: any MP4 or MOV on this computer, such as a film made with flow_assemble."),
  style: z
    .enum(["bold", "highlight", "reveal", "clean", "boxed"])
    .default("bold")
    .describe(
      "bold: big capitals, 1-3 words at a time, the spoken word lights up (the short-form look). highlight: the spoken word sits on a coloured block. reveal: words appear as they are said. clean: classic subtitles. boxed: white words on a dark band.",
    ),
  position: z
    .union([z.enum(["bottom", "middle", "top"]), z.number().min(0).max(100)])
    .default("bottom")
    .describe("bottom, middle or top - or a number for an exact height: how far down the frame the middle of the caption sits, 0 = top edge, 100 = bottom edge."),
  size: z
    .union([z.enum(["small", "medium", "large"]), z.number().min(40).max(250)])
    .default("medium")
    .describe("small, medium, large, or a percentage of the style's normal size (100 = medium, 150 = half again as big)."),
  lead: z
    .number()
    .min(-0.5)
    .max(0.5)
    .optional()
    .describe("Seconds the highlight runs ahead of the voice. Default 0.12; raise it if words still light up late, lower it if early."),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional().describe("Highlight colour as #RRGGBB, for bold, highlight and reveal."),
  letters: z
    .enum(["as_said", "capitals", "lowercase"])
    .optional()
    .describe("as_said keeps normal capitals (sentence starts, names); capitals is the high-energy short-form look; lowercase is the calm, casual look, and names still keep their capital in it. Default: capitals for bold, as_said for the rest."),
  names: z
    .array(z.string().min(1))
    .max(50)
    .optional()
    .describe("Lowercase only: names to keep capitalised even where they start a sentence (e.g. [\"Juno\"]). Names in the middle of a sentence are found by themselves."),
  text: z.string().max(50_000).optional().describe("Corrected words, to fix anything misheard. Timings are kept for every word that still matches; a line break starts a new caption."),
  words: z
    .array(z.object({ text: z.string().min(1), start: z.number().min(0), end: z.number().min(0) }))
    .max(5000)
    .optional()
    .describe("Word timings to use instead of hearing the whole video, e.g. from flow_transcribe on each clip of a joined film, shifted by where each clip starts in it. Use it when the film's own sound (music, a train, crowd) throws the timing off. text still corrects the words on top."),
  language: z
    .string()
    .default("auto")
    .describe(
      "Spoken language as a code: en, es, fr, de, pt, tr, ja, zh, ar... Pass it whenever you know it. auto detects it (a 60 MB detector downloads once). English uses a 148 MB model; every other language a 574 MB one, each downloaded the first time.",
    ),
};

export const shapes = {
  status: { detailed: z.boolean().default(true).describe("false skips the plan/credits readout, which briefly opens Flow's account panel.") },
  generate: {
    project: z.string().min(1).describe("Folder name for the downloaded clips, e.g. 'HotelPromo'."),
    scenes: z.array(sceneSchema).min(1).max(100),
    // A cap given once for the whole call used to be dropped without a word (unknown key), and every scene ran on the
    // default 25: two "quote only" test clips with max_credits 0 were generated and charged (2026-12-16).
    max_credits: z.number().int().min(0).optional().describe("Safety cap for every scene that does not set its own (default 25). 0 = quote only, nothing is generated."),
    flow_project: flowProject,
  },
  wait: {
    job_ids: z.array(z.string()).optional().describe("Job ids from a queued call, or the task_id of a call that answered still_working. Default: every queued job."),
    timeout_seconds: z.number().int().min(5).max(900).default(40).describe("An MCP call returns after at most 40 s whatever this says, so call again until finished is true."),
  },
  cancel: { job_id: z.string() },
  retry: { job_ids: z.array(z.string()).optional().describe("Jobs to re-queue. Default: every failed job.") },
  assets: { kind: z.enum(["image", "video", "scene"]).optional(), flow_project: flowProject },
  download: {
    project: z.string().min(1).describe("Local folder name under the output root."),
    assets: z.array(z.string().min(1)).max(30).default([]).describe("Titles (or title prefixes) from flow_assets, in the order they should be numbered."),
    quality: z.enum(["original", "upscaled"]).default("original"),
    collection: z
      .string()
      .min(1)
      .optional()
      .describe("Name of a Flow collection: every image in it comes down in ONE ZIP (originals), each under its own title. Use it to fetch a batch whose download stopped."),
    flow_project: flowProject,
  },
  assemble: {
    project: z.string().min(1).describe("Same project name used in flow_generate."),
    clips: z.array(z.string()).optional().describe("Absolute clip paths in play order. Default: every scene-NN.mp4 in the project folder (first variant of each)."),
    music: z.string().optional().describe("Absolute path to a music file; looped and trimmed to the film length."),
    music_volume: z.number().min(0).max(1).default(0.25),
    end_hold: z.object({ seconds: z.number().min(0).max(10), fade: z.number().min(0).max(10).optional() }).optional().describe("Hold the last frame this many seconds at the end, fading to black over its last `fade` seconds."),
    music_curve: z.array(z.object({ at: z.number().min(0), volume: z.number().min(0).max(2) })).optional().describe("Music level over the film on top of music_volume: {at: seconds, volume}, straight lines between points. Fade in, drop for a quiet moment, rise for the ending."),
    duck_music: z.boolean().optional().describe("Pull the music down automatically while the voiceover speaks, and let it back up in the gaps."),
    clip_volume: z
      .number()
      .min(0)
      .max(1)
      .default(1)
      .describe("Volume of the clips' own sound, 0-1. Lower it (around 0.2-0.3) so a narration sits clearly on top; 1 keeps it as recorded."),
    voiceover: z.string().optional().describe("Absolute path to a voiceover audio file, starts at 0:00."),
    voice_lines: z
      .array(
        z.object({
          file: z.string().min(1).describe("Take to cut the line from: audio or video (its sound is used)."),
          from: z.number().min(0).optional().describe("Start of the line within the take, seconds (from flow_transcribe word times)."),
          to: z.number().min(0).optional().describe("End of the line within the take, seconds."),
          at: z.number().min(0).describe("Where the line starts in the film, seconds."),
          max_seconds: z.number().min(0.2).optional().describe("Longest it may last; a longer line is sped up slightly (at most 1.25x)."),
        }),
      )
      .max(60)
      .optional()
      .describe(
        "A timed voiceover built from separate lines, each placed at its own moment in the film - for example lines cut from several Flow takes in your avatar's voice, each landing on the title it describes. Replaces `voiceover`.",
      ),
    output_name: z.string().default("final"),
    hold_last_frame: z.boolean().default(true).describe("Freeze the final frame so a longer voiceover is not cut off."),
    trims: z
      .array(
        z
          .object({
            from: z.number().min(0).optional(),
            to: z.number().min(0).optional(),
            volume: z.number().min(0).max(2).optional().describe("This clip's own sound level, 1 = as made. Lower a take whose background noise is louder than the clip before it, so the room does not jump at the cut."),
            fade_in: z.number().min(0).max(2).optional().describe("Seconds to fade this clip's sound in (trimmed edges always get 0.015 s so a cut never clicks)."),
            fade_out: z.number().min(0).max(2).optional().describe("Seconds to fade this clip's sound out."),
            soften_in: z.number().min(0).max(3).optional().describe("For a clip that continues the one before from its last frame: if it starts noticeably sharper than that clip ends (a visible 'skip' at the join), it opens equally soft and sharpens over this many seconds (1 is good). Measured automatically; does nothing when the two already match."),
            saturation: z.number().min(0.5).max(2).optional().describe("Scales this clip's colour (1 = as is). For a clip animated from the last frame of the one before, which can come back paler, so the join shows: measure both sides and match."),
            crop: z
              .object({
                x: z.number().min(0).max(1).optional().describe("Left edge, as a fraction of the width. Default: centred."),
                y: z.number().min(0).max(1).optional().describe("Top edge, as a fraction of the height. Default: centred."),
                w: z.number().min(0.1).max(1).describe("Width kept, as a fraction (0.8 = a 1.25x punch-in)."),
                h: z.number().min(0.1).max(1).optional().describe("Height kept; defaults to w, which keeps the frame's shape."),
              })
              .optional()
              .describe("Punch in on part of this clip, e.g. {x: 0, y: 0, w: 0.78} drops the bottom and right edges to hide something the model put in a corner."),
          })
          .nullable(),
      )
      .optional()
      .describe("One entry per clip, in play order: the seconds of that clip to keep, e.g. [{from: 0.6}, null, {to: 8.4}] cuts a dead start off clip 1 and an awkward pause off the end of clip 3 (null keeps a clip whole). The same clip may be listed twice with two windows to cut a repeated or fluffed line out of its middle. Use flow_transcribe's word times to find the cut points, and never cut inside a stray sound at the start of a take."),
    end_card: z
      .object({
        text: z.string().min(1).max(120).describe("The words, e.g. 'Link in bio' or 'Desk lamp · link below'. A line break starts a new line."),
        seconds: z.number().min(1).max(10).optional().describe("How long it shows. Default 2.5."),
      })
      .optional()
      .describe("A closing card: big centred words over the film's own last frame, blurred and darkened. Free, made on this computer."),
    inserts: z
      .array(
        z.object({
          clip: z.string().min(1).describe("Absolute path of the cutaway clip, e.g. a product close-up."),
          over: z.number().int().min(1).describe("Which clip it covers, counting from 1 in play order."),
          at: z.number().min(0).describe("Where it starts, in seconds into that clip's kept part (after its trim)."),
          seconds: z.number().min(0.2).optional().describe("How long it shows. Default: as long as the cutaway lasts, or to the end of the covered clip."),
          from: z.number().min(0).optional().describe("Start inside the cutaway clip. Default 0."),
          volume: z.number().min(0).max(1).optional().describe("The cutaway's own sound under the covered clip's sound. Default 0.3."),
          crop: z
            .object({ x: z.number().min(0).max(1).optional(), y: z.number().min(0).max(1).optional(), w: z.number().min(0.1).max(1), h: z.number().min(0.1).max(1).optional() })
            .optional()
            .describe("Crop the cutaway like a clip's `trims` crop (fractions), e.g. to take a vertical picture out of a 16:9 export."),
        }),
      )
      .optional()
      .describe("B-roll cutaways: show another clip's picture over part of a clip while that clip's own sound keeps playing - the person keeps talking over the product shot and the picture cuts back to them mid-take, in sync and at the same loudness. Better than voice_lines when the line comes from one of the film's own clips."),
    size: z
      .string()
      .regex(/^\d{2,4}x\d{2,4}$/)
      .optional()
      .describe("Film size as WIDTHxHEIGHT, e.g. '1080x1920' for a phone-ready vertical master. Default: the biggest clip, after any crop."),
    loudness: z
      .number()
      .min(-30)
      .max(-9)
      .optional()
      .describe("Level the finished film's sound to this loudness in LUFS. Flow's takes come out near -24, which is quiet on a phone; social video sits around -14."),
    remove_watermark: z
      .boolean()
      .optional()
      .describe("Paint out the sparkle mark Google's video models put in the bottom-right corner, found automatically and filled from the pixels around it (no crop). The invisible SynthID mark stays, and platforms still expect an AI-content label."),
    watermark_margin: z.number().min(0).max(40).optional().describe("With remove_watermark: grow the mask by this many pixels and make it a diamond. Use about 10 after a long Extend chain, where the mark has been redrawn thicker. Look at the corner afterwards."),
  },
  transcribe: {
    video: z.string().min(1).describe("Absolute path of a video or audio file on this computer."),
    language: z.string().default("auto").describe("Spoken language code (en, es, tr, ja...) or auto. Pass it whenever you know it."),
    words: z.boolean().default(true).describe("Include every word with its start and end time in seconds."),
  },
  caption_preview: captionFields,
  presenter: {
    project: z.string().min(1).describe("Films folder to save into."),
    presenter: z.string().min(1).describe("Absolute path of the talking recording (an avatar video, say). Its sound plays throughout."),
    segments: z
      .array(
        z.object({
          from: z.number().min(0).describe("Start in the recording, in seconds."),
          to: z.number().min(0).describe("End in the recording, in seconds."),
          layout: z.enum(["full", "corner"]).describe("full: the presenter fills the frame. corner: a circle in the corner over `background`."),
          zoom: z
            .object({ from: z.number().min(1).max(3).optional(), to: z.number().min(1).max(3).optional(), x: z.number().min(0).max(1).optional(), y: z.number().min(0).max(1).optional() })
            .optional()
            .describe("Full layout only. A slow move from `from` to `to`, where 1 is the whole frame; x and y are the point to zoom toward, as fractions of the frame (default 0.5, 0.45)."),
          background: z
            .object({
              clip: z.string().min(1),
              from: z.number().min(0).optional(),
              retime: z.array(z.object({ from: z.number().min(0), to: z.number().min(0), speed: z.number().min(0.1).max(8) })).optional().describe("Parts of the clip to play faster or slower, so its action lands on the presenter's words. Times are in the original clip; `from` above is measured after this."),
            })
            .optional()
            .describe("Corner layout only: the clip behind the presenter, and where in it to start."),
          shrink: z.number().min(0.1).max(3).optional().describe("Corner layout only: animate from full frame into the circle over this many seconds at the start of the stretch."),
        }),
      )
      .min(1)
      .describe("The film in order. Each stretch is cut in as listed."),
    corner: z
      .object({
        position: z.enum(["bottom-right", "bottom-left", "top-right", "top-left"]).optional(),
        size: z.number().min(0.15).max(0.7).optional().describe("Circle diameter as a fraction of the frame's height. Default 0.36: readable on a phone."),
        face: z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1), w: z.number().min(0.1).max(1) }).optional().describe("The square of the recording to show in the circle: centre x, centre y, width, as fractions of the recording."),
        margin: z.number().min(0).max(0.2).optional(),
        ring_color: z.string().optional(),
      })
      .optional(),
    size: z.string().regex(/^\d{2,4}x\d{2,4}$/).optional().describe("Film size. Default 1920x1080."),
    output_name: z.string().optional(),
  },
  captions: {
    ...captionFields,
    project: z.string().optional().describe("Films folder to save into. Default: the video's own folder when it is already in the films folder, otherwise 'Captions'."),
  },
  caption_setup: {},
  agent: {
    project: z.string().min(1).describe("Folder name for the downloaded images."),
    scenes: z.array(z.string().min(1)).min(1).max(50).describe("One image description per scene, in order."),
    aspect_ratio: z.enum(IMAGE_ASPECTS).default("16:9").describe("Any of Flow's 14 image shapes: 21:9, 16:9, 4:3, 3:2, 5:4, 4:1, 8:1, 9:16, 3:4, 2:3, 4:5, 1:4, 1:8, 1:1."),
    download_quality: z.enum(["original", "upscaled"]).optional(),
    references: z
      .array(
        z.object({
          image: z.string().min(1).describe("Absolute image path, or 'asset:<title>' for an image or character already in the Flow project."),
          name: z.string().min(1).max(40).describe("Short name the scenes use for it, e.g. 'Ines' or 'the station'."),
          kind: z
            .enum(["character", "place", "object"])
            .optional()
            .describe("'place' makes it the setting: its layout, landforms, props and light are kept, seen from each scene's own angle. 'character' (default) and 'object' keep only the likeness, never the reference's pose or background."),
        }),
      )
      .max(10)
      .optional()
      .describe(
        "Reference images for the whole batch (characters, places, objects), attached once in the agent's composer like the + button does, so every scene stays on-model. Pair with scene_references to say which scenes use which.",
      ),
    scene_references: z
      .array(z.array(z.string()))
      .optional()
      .describe("One list per scene, in scene order: the reference names that scene uses (empty list for none). Without it the agent decides which references fit each scene."),
    flow_project: flowProject,
  },
  voices: {},
  narrate: {
    project: z.string().min(1).describe("Folder for the narration audio."),
    engine: z
      .enum(["kokoro", "gemini"])
      .default("kokoro")
      .describe(
        "'kokoro' (the default) is Kokoro, a free voice that runs on this computer: no key, no quota, any length; the first take downloads its engine and model once (about 500 MB). 'gemini' uses Google AI Studio's text-to-speech - the same voices Flow has, free on the AI Studio tier but with a daily limit, needs a key in ~/.flow-mcp/gemini-key; when that limit is used up the take is recorded with Kokoro instead and the result says so.",
      ),
    text: z.string().min(1).max(3000).describe("The line to speak. About 2.5 words per second: 25 words fit 10 s, 75 words fit 30 s. Record a whole narration in one take."),
    voice: z
      .string()
      .min(1)
      .optional()
      .describe("Voice name from flow_voices for the chosen engine. Defaults: am_michael for Kokoro (try af_heart, af_bella, bf_emma), Charon for Google (Aoede, Gacrux...)."),
    speed: z.number().min(0.5).max(2).optional().describe("Kokoro only: speaking speed, 1 = normal. 0.9 is a calmer narrator pace."),
    style: z.string().max(200).optional().describe("Delivery note for the 'gemini' engine, e.g. 'slowly and warmly'. Keep it to a few words: long notes make the model ramble. Words like 'quiet', 'hushed', 'soft' or 'close to the mic' make it WHISPER (no voiced sound at all); for a tense read that is still spoken, say e.g. 'full clear voice, uneasy'."),
  },
  edit: {
    project: z.string().min(1).describe("Local folder for the edited clip."),
    asset: z.string().min(1).describe("Title (or title prefix) of a video already in the Flow project; see flow_assets."),
    prompt: z.string().min(1).describe("What to change, e.g. 'change the time of day to golden hour', 'remove the cup', 'make it snow'."),
    acknowledge_cost: z
      .literal(true)
      .describe("Must be true. Flow shows no quote for edits, so max_credits cannot protect you: a 4 s clip cost 20 credits when measured. The real cost is reported on the finished job."),
    download_quality: z.enum(["original", "upscaled"]).optional(),
    flow_project: flowProject,
  },
  extend: {
    project: z.string().min(1).describe("Local folder for the extended clip."),
    asset: z.string().min(1).describe("Title (or title prefix) of a video already in the Flow project; see flow_assets. Flow adds the new seconds to this same clip, so extend it again for a longer shot."),
    prompt: z
      .string()
      .min(1)
      .describe("What happens next, as one continuous moment: who does what, any spoken line in quotes at the moment it is said. 'Continue the scene seamlessly for N seconds' and 'keep the same characters, style and lighting' are added unless the prompt already says so."),
    seconds: z.number().int().min(3).max(10).default(8).describe("How many seconds to add, 3 to 10 per extension."),
    max_credits: z.number().int().min(0).default(25).describe("Safety cap: nothing is generated if Flow quotes more than this. 1 credit a second on a 360p clip, 3 on a 720p one: 10 s at 720p is 30, above the default."),
    download_quality: z.enum(["original", "upscaled"]).optional(),
    flow_project: flowProject,
  },
  continue_shot: {
    project: z.string().min(1).describe("Local folder for the new clip."),
    from_asset: z.string().min(1).describe("Title (or title prefix) of the video to continue from; see flow_assets."),
    prompt: z.string().min(1).describe("What happens in the new clip, written as one continuous shot with one camera move."),
    attach: z
      .array(z.string().min(1))
      .max(3)
      .optional()
      .describe("Characters or avatars to keep attached, by name, e.g. ['Me'] for your own Flow avatar or ['Pip']. This is the whole point of this tool: the normal composer cannot hold a character and a start frame at the same time."),
    aspect_ratio: z.enum(["16:9", "9:16"]).default("16:9"),
    mode: z
      .enum(["exact", "likeness"])
      .default("exact")
      .describe(
        "'exact' uses Flow's first-frame animation (I2V): the clip begins on the source clip's real last frame, invisible cut, but attached characters are IGNORED - the likeness has to come from the frame itself. 'likeness' uses reference-to-video (R2V): the character stays locked but the opening frame is only approximate. Flow cannot do both; this is a model limit, not a UI one.",
      ),
    acknowledge_cost: z
      .literal(true)
      .describe("Must be true. Agent mode shows no credit quote before it runs, so max_credits cannot protect you; the real cost is reported on the finished job."),
    download_quality: z.enum(["original", "upscaled"]).optional(),
    force: z
      .boolean()
      .optional()
      .describe("Skip the guard that refuses to run when Flow already holds a fresh-looking continuation of this clip. Only pass it when you have checked the grid and genuinely want another paid take."),
    flow_project: flowProject,
  },
  trash: { name: z.string().min(1).describe("Exact title of the item to move to Flow's Trash, as listed by flow_assets."), flow_project: flowProject },
  set_key: { key: z.string().min(1).max(200) },
  discard: { path: z.string().min(1).describe("A saved film, still, narration or whole project folder inside the films folder, to move to this computer's bin (Mac Trash, Windows Recycle Bin).") },
  outputs: {},
  characters: { flow_project: flowProject },
  character_edit: {
    name: z.string().min(1).describe("Character to change, as listed by flow_characters."),
    change: z
      .string()
      .min(1)
      .max(600)
      .optional()
      .describe(
        "What to change about the look, e.g. 'make his coat red, keep everything else the same'. Leave it out to only save the character's current portrait (after a change made by hand in Flow, or one whose portrait never arrived).",
      ),
    look: z
      .string()
      .min(1)
      .max(1500)
      .optional()
      .describe(
        "The character's whole description AFTER the change, e.g. the old one with 'navy coat' swapped for 'red coat'. Scenes quote it word for word to hold the design, so a stale colour in it fights the new portrait. Without it, the change is added to the end of the old description.",
      ),
    flow_project: flowProject,
  },
  new_project: {
    title: z.string().max(80).optional().describe("Name for the new project, e.g. 'Desk lamp UGC ad'. Default: Flow's own date-and-time name."),
    new_tab: z
      .boolean()
      .optional()
      .describe("true opens the new project in a tab of its own and leaves the other tabs on their projects, so it can be worked on at the same time as them: pass the returned flow_project to the other tools. Default: the default Flow tab moves to the new project."),
  },
  parallel: {
    max_tabs: z
      .number()
      .int()
      .min(1)
      .max(MAX_PARALLEL)
      .optional()
      .describe(`How many Flow projects (tabs) may work at the same time, 1 to ${MAX_PARALLEL}. 1 is one job at a time. Leave it out to read the current setting.`),
  },
  character: {
    name: z.string().min(1).max(60).describe("Character name; scenes then reference it as 'asset:<name>' in reference_images."),
    describe: z
      .string()
      .max(1200)
      .optional()
      .describe("What the character looks like. Flow draws the portrait first (free image), then builds the character from it. Use this or `image`."),
    image: z
      .string()
      .min(1)
      .optional()
      .describe("Existing picture instead of `describe`: absolute path, or 'asset:<title>' of an image already in the Flow project."),
    aspect_ratio: z.enum(["3:4", "1:1", "9:16", "16:9", "4:3"]).optional().describe("Frame for the drawn portrait when using `describe`. Default 3:4."),
    look: z
      .string()
      .max(1200)
      .optional()
      .describe("With `image`: the person in the picture in words (face, hair, clothes). Every scene's character lock quotes it word for word, so describe only what the picture shows. Without it, an older description saved under the same name is dropped."),
    personality: z.string().max(500).optional().describe("How the character acts; Flow uses it when crafting scenes."),
    voice: z.string().optional().describe("Flow voice name, e.g. 'Charon' (male, informative) or 'Aoede' (female, breezy)."),
    flow_project: flowProject,
  },
  techniques: { category: z.enum(["camera", "product", "transition", "image"]).optional() },
};

type Args<K extends keyof typeof shapes> = z.infer<z.ZodObject<(typeof shapes)[K]>>;

export const jobView = ({ id, status, params, files, attempts, credits, progress, note, error, failed_scenes, startedAt, finishedAt }: Job) => ({
  id,
  status,
  flow_project: params.flow_project,
  // When it started and ended, so jobs that ran side by side in different tabs can be seen to have.
  started: startedAt,
  finished: status === "queued" || status === "running" ? undefined : finishedAt,
  project: params.output_dir,
  scene: params.file_stem,
  prompt: params.prompt,
  attempts,
  credits,
  progress,
  files,
  note,
  error,
  failed_scenes,
});

// One implementation runs in whichever process owns the Flow tab; the other process talks to it over HTTP (remote.ts).
export interface Core {
  status(a: Args<"status">): Promise<unknown>;
  generate(a: Args<"generate">): Promise<unknown>;
  wait(a: Args<"wait">): Promise<unknown>;
  cancel(a: Args<"cancel">): Promise<unknown>;
  retry(a: Args<"retry">): Promise<unknown>;
  assets(a: Args<"assets">): Promise<unknown>;
  download(a: Args<"download">): Promise<unknown>;
  assemble(a: Args<"assemble">): Promise<unknown>;
  techniques(a: Args<"techniques">): Promise<unknown>;
  voices(): Promise<unknown>;
  narrate(a: Args<"narrate">): Promise<unknown>;
  new_project(a: Args<"new_project">): Promise<unknown>;
  character(a: Args<"character">): Promise<unknown>;
  characters(a: Args<"characters">): Promise<unknown>;
  parallel(a: Args<"parallel">): Promise<unknown>;
  character_edit(a: Args<"character_edit">): Promise<unknown>;
  edit(a: Args<"edit">): Promise<unknown>;
  extend(a: Args<"extend">): Promise<unknown>;
  trash(a: Args<"trash">): Promise<unknown>;
  discard(a: Args<"discard">): Promise<unknown>;
  set_key(a: Args<"set_key">): Promise<unknown>;
  continue_shot(a: Args<"continue_shot">): Promise<unknown>;
  agent(a: Args<"agent">): Promise<unknown>;
  outputs(): Promise<unknown>;
  transcribe(a: Args<"transcribe">): Promise<unknown>;
  caption_preview(a: Args<"caption_preview">): Promise<unknown>;
  captions(a: Args<"captions">): Promise<unknown>;
  presenter(a: Args<"presenter">): Promise<unknown>;
  caption_setup(): Promise<unknown>;
}

// Flow's own voices: still offered when giving a character a voice, but narration no longer goes through Flow.
export const VOICES = [
  { name: "Achernar", description: "female, soft, high pitch" },
  { name: "Achird", description: "male, friendly, mid pitch" },
  { name: "Algenib", description: "male, gravelly, low pitch" },
  { name: "Algieba", description: "male, easy-going, mid-low pitch" },
  { name: "Alnilam", description: "male, firm, mid-low pitch" },
  { name: "Aoede", description: "female, breezy, mid pitch" },
  { name: "Autonoe", description: "female, bright, mid pitch" },
  { name: "Callirrhoe", description: "female, easy-going, mid pitch" },
  { name: "Charon", description: "male, informative, lower pitch" },
  { name: "Despina", description: "female, smooth, mid pitch" },
  { name: "Enceladus", description: "male, breathy, lower pitch" },
  { name: "Erinome", description: "female, clear, mid pitch" },
  { name: "Fenrir", description: "male, excitable, younger pitch" },
  { name: "Gacrux", description: "female, mature, mid pitch" },
  { name: "Iapetus", description: "male, clear, mid-low pitch" },
];

// A clip in the newest few that looks like a continuation of `from_asset` already made: the reason to stop, or nothing.
function echoOf(from_asset: string, assets: { name: string; kind: string }[]): string | undefined {
  const recent = assets.slice(0, 6).filter((a) => a.kind === "video");
  const source = from_asset.toLowerCase();
  const echo = recent.find((a) => {
    const n = a.name.toLowerCase();
    return n !== source && !n.startsWith(source) && words(n).some((w) => words(source).includes(w));
  });
  if (!echo) return undefined;
  return (
    `Flow already holds a recent clip called "${echo.name}", which looks like a continuation of "${from_asset}" that may have just been generated and charged for. ` +
    `Check it with flow_assets / flow_download before spending again. Pass force: true if you really do want another take.`
  );
}

const BUSY = "A job is running in that Flow project's tab. Wait for it to finish (flow_wait), then retry. Other projects' tabs are not affected.";

// How many tabs may work at once: the user's saved choice (flow_parallel), else FLOW_MCP_PARALLEL, else 3.
const SETTINGS_FILE = join(HOME_DIR, "settings.json");
const loadSettings = (): { parallel?: number } => {
  try {
    return JSON.parse(readFileSync(SETTINGS_FILE, "utf8")) as { parallel?: number };
  } catch {
    return {};
  }
};
const clampTabs = (n: unknown): number | undefined => {
  const v = Math.floor(Number(n));
  return Number.isFinite(v) && v >= 1 ? Math.min(MAX_PARALLEL, v) : undefined;
};

export class LocalCore implements Core {
  private settings = loadSettings();
  private maxTabs = () => clampTabs(this.settings.parallel) ?? clampTabs(process.env.FLOW_MCP_PARALLEL) ?? DEFAULT_PARALLEL;

  // The lane of the default tab, for the rare job queued without a project. Asked once per second at most: the queue
  // asks for every waiting job on every pass. A Chrome that cannot be reached is not asked again for ten seconds - each
  // try starts Chrome and waits for it, and several waiting jobs used to mean several tries in a row.
  private defaultLane: { at: number; lane: string; failed: boolean } | undefined;
  private async laneOfDefaultTab(): Promise<string> {
    const known = this.defaultLane;
    if (known && Date.now() - known.at < (known.failed ? 10_000 : 1000)) return known.lane;
    const lane = await defaultFlowPage().then((p) => projectIdOf(p.url()) ?? "", () => undefined);
    this.defaultLane = { at: Date.now(), lane: lane ?? "", failed: lane === undefined };
    return lane ?? "";
  }

  private queue: JobQueue = new JobQueue(
    async (job) => {
      const { chain_from, reference_from } = job.params;
      if (reference_from) {
        const still = this.queue.get(reference_from)?.files.find((f) => /\.(jpe?g|png|webp)$/i.test(f));
        if (!still) throw new Error(`reference_previous: the previous scene (${reference_from}) produced no image.`);
        job.params.reference_images = [still, ...(job.params.reference_images ?? []).filter((r) => r !== still)].slice(0, 3);
      }
      // A clip given as the first frame means "carry on from where it ends", so a clip made in an earlier call can be
      // continued after the user has looked at it.
      const ff = job.params.first_frame;
      if (ff && !ff.startsWith("asset:") && /\.(mp4|webm|mov)$/i.test(ff))
        job.params.first_frame = job.params.first_frame_at !== undefined ? await extractFrameAt(ff, job.params.first_frame_at) : await extractLastFrame(ff);
      // And a clip given as the last frame means "end where it begins": with both, a middle clip can be redone without
      // touching the clips on either side.
      const lf = job.params.last_frame;
      if (lf && !lf.startsWith("asset:") && /\.(mp4|webm|mov)$/i.test(lf)) job.params.last_frame = await extractFirstFrame(lf);
      if (chain_from) {
        const clip = this.queue.get(chain_from)?.files.find((f) => /\.(mp4|webm|mov)$/i.test(f));
        if (!clip) throw new Error(`chain_previous: the previous scene (${chain_from}) produced no video, so this scene was skipped.`);
        job.params.first_frame = await extractLastFrame(clip);
      }
      // The job's own tab: the one holding its project (opened if no tab has it), or the default tab. Everything the
      // runner does goes to that tab and no other, for as long as it runs.
      return this.onProjectTab(job.params.flow_project, true, () =>
        alongside(job, async () => {
          if (job.params.continue_from) {
            if (job.params.continue_guard) {
              const echo = echoOf(job.params.continue_from, await listAssets());
              if (echo) throw new Error(echo);
            }
            return runContinue(job);
          }
          if (job.params.agent_scenes) return runAgentBatch(job);
          if (job.params.edit_asset) return runEdit(job);
          if (job.params.extend_asset) return runExtend(job);
          return runGeneration(job);
        }),
      ).catch((err: Error) => {
        // With a tab per project a tab can be closed under its job. Say so, instead of Playwright's own words.
        if (!/Target page, context or browser has been closed/i.test(err?.message ?? "")) throw err;
        throw new Error(
          "The Flow tab this job was working in was closed (or Chrome quit) while it ran. Look at the project in Flow before running it again: a generation that had already started may still finish there, and be charged.",
        );
      });
    },
    {
      concurrency: () => this.maxTabs(),
      lane: (job) => job.params.flow_project ?? this.laneOfDefaultTab(),
      // Agent mode's "generate without asking" switch and image defaults save by themselves and are put back when the
      // job ends; whether Flow keeps them per project or per account is not known, so two agent-mode jobs never overlap.
      exclusive: (job) => (job.params.agent_scenes || job.params.continue_from ? "agent" : undefined),
      waitsFor: (job) => [job.params.chain_from, job.params.reference_from].filter((id): id is string => Boolean(id)),
    },
  );

  // The project a new job is tied to: the one named, else the one the default tab shows right now. Fixed when the job is
  // queued, so a job never follows the default tab to another project while it waits. If Chrome cannot be asked within
  // a few seconds (it is still starting), the call does not wait for it: the job stays untied and takes the default tab
  // when it starts, as before.
  private async pin(flow_project: string | undefined): Promise<string | undefined> {
    if (flow_project) return projectRef(flow_project);
    const asked = defaultFlowPage().then((p) => projectIdOf(p.url()), () => undefined);
    const late = new Promise<undefined>((done) => {
      const timer = setTimeout(() => done(undefined), 8000);
      timer.unref?.();
    });
    return Promise.race([asked, late]);
  }

  // ONE THING AT A TIME PER TAB. The queue keeps jobs apart by lane (a project id), but what must never be shared is a
  // tab: the default tab can change project (flow_new_project), and a job queued without a project takes whatever the
  // default tab shows when it starts. So everything that drives a tab - a job or a tool call - takes that tab's turn.
  private tabTurns = new WeakMap<Page, Promise<unknown>>();
  private jobTabs = new Set<Page>();
  private toolTabs = new Map<Page, number>();
  private inTurn<T>(page: Page, work: () => Promise<T>): Promise<T> {
    const before = this.tabTurns.get(page) ?? Promise.resolve();
    const mine = before.then(work);
    this.tabTurns.set(page, mine.catch(() => {}));
    return mine;
  }

  // Runs `work` in the tab of the named project (the default tab when none is named), once that tab is free.
  private async onProjectTab<T>(id: string | undefined, asJob: boolean, work: () => Promise<T>): Promise<T> {
    const moved = Symbol("moved");
    for (let attempt = 0; attempt < 3; attempt++) {
      const page = await pageForProject(id);
      const out = await this.inTurn(page, async () => {
        // The wait for the turn can outlast the tab's stay in this project (flow_new_project moved it on while we
        // waited): it is then no longer this work's tab, and the project gets a tab of its own.
        if (id && projectIdOf(page.url()) !== id) return moved;
        if (asJob) this.jobTabs.add(page);
        try {
          return await withFlowPage(page, work);
        } finally {
          if (asJob) this.jobTabs.delete(page);
        }
      });
      if (out !== moved) return out as T;
    }
    throw new Error(`The tab for Flow project ${id} kept moving to another project, so nothing was done. Try again.`);
  }

  // Runs something that drives a project's tab outside the queue (a listing, a download, a character). It refuses while
  // a job is driving that tab, keeps the queue from starting one there until it is done, and takes its turn behind any
  // other such call on the same tab. Other projects' tabs carry on.
  private async onTab<T>(flow_project: string | undefined, work: () => Promise<T>): Promise<T> {
    const id = flow_project ? projectRef(flow_project) : undefined;
    const page = await pageForProject(id);
    const lane = projectIdOf(page.url()) ?? "";
    if (this.queue.runningIn(lane) || this.jobTabs.has(page)) throw new Error(BUSY);
    const release = this.queue.hold(lane);
    this.toolTabs.set(page, (this.toolTabs.get(page) ?? 0) + 1);
    try {
      return await this.onProjectTab(id, false, work);
    } finally {
      const left = (this.toolTabs.get(page) ?? 1) - 1;
      if (left > 0) this.toolTabs.set(page, left);
      else this.toolTabs.delete(page);
      release();
    }
  }

  async status({ detailed }: Args<"status">) {
    // The balance readout opens the account panel in the default tab, so it is only made when nothing is driving that
    // tab, takes the tab's turn like any other call, and the queue starts nothing there while the panel is open.
    const page = await defaultFlowPage();
    const lane = projectIdOf(page.url()) ?? "";
    const idle = !this.queue.runningIn(lane) && !this.jobTabs.has(page) && !this.toolTabs.has(page);
    let flow;
    if (detailed && idle) {
      const release = this.queue.hold(lane);
      try {
        flow = await this.inTurn(page, () => withFlowPage(page, () => getFlowState(true)));
      } finally {
        release();
      }
    } else flow = await withFlowPage(page, () => getFlowState(false));
    // Projects are open, just not in the default tab (it sits on Flow's home page): that is not "nothing to work in".
    const elsewhere = flow.signedIn && !flow.inProject;
    const tabs = await listTabs().then(
      (all) =>
        all.map(({ flow_project, title, url, default: first }) => ({
          flow_project,
          title,
          url,
          default: first || undefined,
          working: flow_project && this.queue.runningIn(flow_project) ? true : undefined,
        })),
      () => [],
    );
    if (elsewhere && tabs.some((t) => t.flow_project)) {
      flow.hint = "The default Flow tab has no project open, but other tabs do (see `tabs`). Name one with flow_project, or open a project in the default tab.";
    }
    return {
      flow,
      tabs,
      parallel: { max_tabs: this.maxTabs(), note: "Jobs in different Flow projects run at the same time, one tab each; jobs in one project run in order. flow_parallel changes how many tabs may work at once." },
      pacing: this.queue.pausedReason,
      output_root: OUTPUT_ROOT,
      jobs: this.queue.list().map(jobView),
    };
  }

  async parallel({ max_tabs }: Args<"parallel">) {
    if (max_tabs !== undefined) {
      this.settings = { ...loadSettings(), parallel: max_tabs };
      mkdirSync(HOME_DIR, { recursive: true });
      writeFileSync(SETTINGS_FILE, JSON.stringify(this.settings, null, 2));
      this.queue.kick();
    }
    const n = this.maxTabs();
    return {
      max_tabs: n,
      note:
        n === 1
          ? "One job at a time, with a pause between jobs."
          : `Up to ${n} Flow projects work at the same time, one tab each. Jobs inside one project still run in order, so give each piece of work its own flow_project to run them side by side.`,
    };
  }

  async generate({ project, scenes, max_credits, flow_project }: Args<"generate">) {
    const invalid = scenes.findIndex((s, i) => s.chain_previous && (i === 0 || s.first_frame || s.type === "image"));
    if (invalid >= 0) {
      throw new Error(`Scene ${invalid + 1}: chain_previous needs a preceding video scene in the same call and cannot be combined with first_frame.`);
    }
    const noPrev = scenes.findIndex((s, i) => s.reference_previous && i === 0);
    if (noPrev >= 0) throw new Error("Scene 1 has no previous scene to reference.");
    const wideVideo = scenes.findIndex((s) => s.type !== "image" && s.aspect_ratio && s.aspect_ratio !== "16:9" && s.aspect_ratio !== "9:16");
    if (wideVideo >= 0) throw new Error(`Scene ${wideVideo + 1}: video comes only in 16:9 or 9:16; ${scenes[wideVideo].aspect_ratio} is for images.`);
    const onlyNew = scenes.findIndex(
      (s) => s.type === "image" && s.aspect_ratio && !CLASSIC_ASPECTS.includes(s.aspect_ratio) && s.model && /\bpro\b|\blite\b/i.test(s.model),
    );
    if (onlyNew >= 0) {
      throw new Error(`Scene ${onlyNew + 1}: ${scenes[onlyNew].aspect_ratio} images come only from Nano Banana 3 (the default: leave model out) or 2.1. ${scenes[onlyNew].model} makes 16:9, 9:16, 4:3, 3:4 and 1:1.`);
    }
    const unknown = scenes.find((s) => s.technique && !techniqueById(s.technique));
    if (unknown) throw new Error(`Unknown technique "${unknown.technique}". Call flow_techniques for valid ids.`);

    const pinned = await this.pin(flow_project);
    const output_dir = projectDir(project);
    // Continue numbering after whatever is already on disk or queued, so reruns never overwrite earlier scenes.
    const onDisk = existsSync(output_dir) ? readdirSync(output_dir).map((f) => Number(f.match(/^scene-(\d+)/)?.[1] ?? 0)) : [];
    const queued = this.queue.list().filter((j) => j.params.output_dir === output_dir).map((j) => Number(j.params.file_stem.match(/\d+/)?.[0] ?? 0));
    const offset = Math.max(0, ...onDisk, ...queued);
    const jobs: Job[] = [];
    for (const [i, { chain_previous, reference_previous, technique, outfit, on_screen_text, ...scene }] of scenes.entries()) {
      const phrase = technique ? techniqueById(technique)!.phrase : "";
      // A referenced character must come out identical, not merely similar, so the scene says so explicitly. The
      // wording stays medium-neutral: the same lock has to serve a flat cartoon character and a photoreal avatar.
      const cast = (scene.reference_images ?? [])
        .filter((r) => r.startsWith("asset:"))
        .map((r) => r.slice(6).trim())
        .filter((n) => characterLook(n) !== undefined || /^[\w .'-]{1,60}$/.test(n));
      // With an outfit the lock still pins face, hair and build, but the clothes come from the scene: otherwise the
      // saved look (Skye's denim shirt) fights a costume the prompt asks for.
      const lock = cast.length
        ? ` CHARACTER LOCK — ${cast.join(" and ")} must match the reference image exactly, as if copying it: same head shape and size, same face, same eyes, same hair, same skin, same build and proportions,${outfit ? "" : " same clothing items in the same colours,"} same hands, and the same rendering style and level of realism as the reference. Never redesign, ${outfit ? "" : "restyle, "}re-proportion, re-age or re-colour them${outfit ? "" : ", and never swap an item for a similar one"}.${cast
            .map((n) => (characterLook(n) ? ` ${n} is exactly: ${characterLook(n)}.` : ""))
            .join("")}${outfit ? ` WARDROBE IN THIS SCENE: ${outfit.trim().replace(/\.$/, "")}. This replaces any clothing in the reference image or the description above, and stays identical for the whole scene.` : ""}`
        : "";
      // Omni burns its own subtitles into talking clips now and then, garbled ("thyel", "voch"), even when the prompt
      // says "no captions" near the end (protein soda clip 1, 15 credits). Every video therefore opens AND closes on it,
      // unless the scene really wants words in the picture. Captions are added afterwards by flow_captions.
      const noText = scene.type !== "image" && !on_screen_text;
      const textFirst = noText ? "NO SUBTITLES, NO CAPTIONS, NO TEXT OF ANY KIND ON SCREEN. " : "";
      const textLast = noText
        ? " NO TEXT ON SCREEN: never add subtitles, captions, titles, speech transcripts, words or letters anywhere in the picture, at any moment; any speech is heard only, never written."
        : "";
      const inherit = reference_previous
        ? " Match the previous image exactly for the subject's appearance, colour palette, lighting and rendering style; this is the same scene a moment later."
        : "";
      jobs.push(
        this.queue.add({
          ...scene,
          max_credits: scene.max_credits ?? max_credits ?? 25,
          prompt: `${textFirst}${scene.prompt.trim().replace(/\.?$/, ".")}${phrase ? ` ${phrase}` : ""}${lock}${inherit}${textLast}`,
          chain_from: chain_previous ? jobs[i - 1].id : undefined,
          reference_from: reference_previous ? jobs[i - 1].id : undefined,
          flow_project: pinned,
          output_dir,
          file_stem: `scene-${String(offset + i + 1).padStart(2, "0")}`,
        }),
      );
    }
    return { output_dir, flow_project: pinned, jobs: jobs.map(jobView) };
  }

  async wait({ job_ids, timeout_seconds }: Args<"wait">) {
    const pick = () => (job_ids ? job_ids.map((id) => this.queue.get(id)).filter((j): j is Job => Boolean(j)) : this.queue.list());
    const deadline = Date.now() + timeout_seconds * 1000;
    while (Date.now() < deadline && pick().some((j) => j.status === "queued" || j.status === "running")) {
      await new Promise((r) => setTimeout(r, 3000));
    }
    const jobs = pick();
    return {
      finished: jobs.every((j) => j.status !== "queued" && j.status !== "running"),
      pacing: this.queue.pausedReason,
      jobs: jobs.map(jobView),
    };
  }

  async cancel({ job_id }: Args<"cancel">) {
    const job = this.queue.cancel(job_id);
    if (!job) throw new Error(`No job with id ${job_id}. Use flow_status to list jobs.`);
    return jobView(job);
  }

  async retry({ job_ids }: Args<"retry">) {
    const ids = job_ids ?? this.queue.list().filter((j) => j.status === "failed" || j.failed_scenes?.length).map((j) => j.id);
    const jobs: Job[] = [];
    for (const id of ids) {
      const job = this.queue.get(id);
      const p = job?.params;
      if (job?.failed_scenes?.length && p?.agent_scenes && job.status === "done") {
        // A batch that finished with some images still failed: make just those again, under their own scene numbers,
        // instead of re-running the whole batch. The list moves to the new job, so it is never retried twice.
        const base = Number(p.file_stem.match(/\d+/)?.[0] ?? 1);
        const numbers = p.agent_numbers ?? p.agent_scenes.map((_, i) => base + i);
        const pick = job.failed_scenes.map((n) => numbers.indexOf(n)).filter((i) => i >= 0);
        job.failed_scenes = undefined;
        jobs.push(
          this.queue.add({
            ...p,
            prompt: `Agent batch: ${pick.length} failed image(s) again`,
            agent_scenes: pick.map((i) => p.agent_scenes![i]),
            agent_numbers: pick.map((i) => numbers[i]),
            agent_scene_refs: p.agent_scene_refs ? pick.map((i) => p.agent_scene_refs![i]) : undefined,
            file_stem: `scene-${String(numbers[pick[0]]).padStart(2, "0")}`,
          }),
        );
        continue;
      }
      const again = this.queue.retry(id);
      if (again) jobs.push(again);
    }
    if (!jobs.length) throw new Error("Nothing to retry: no failed jobs, and no batch with failed images.");
    return { jobs: jobs.map(jobView) };
  }

  async assets({ kind, flow_project }: Args<"assets">) {
    return this.onTab(flow_project, async () => (await listAssets()).filter((a) => !kind || a.kind === kind).map(({ name, kind }) => ({ name, kind })));
  }

  async download({ project, assets, quality, collection, flow_project }: Args<"download">) {
    if (!assets.length && !collection) throw new Error("Name the assets to download, or a collection.");
    return this.onTab(flow_project, async () => {
      const dir = projectDir(project);
      mkdirSync(dir, { recursive: true });
      const files: string[] = collection ? await downloadCollection(collection, dir) : [];
      for (const name of assets) {
        try {
          files.push(...(await downloadAsset(name, this.nextClip(dir), quality)));
        } catch (err) {
          throw new Error(`${err instanceof Error ? err.message : err} (downloaded so far: ${files.length})`);
        }
      }
      return { dir, files };
    });
  }

  // Numbering from 1 every call overwrote clips fetched earlier - it destroyed a finished shot once. So it carries on
  // from the highest clip-NN on disk; and since two projects can now download into one folder at the same moment, a
  // number is handed out once and never again, whether or not its file has arrived yet.
  private issued = new Map<string, number>();
  private nextClip(dir: string): string {
    const onDisk = Math.max(0, ...readdirSync(dir).map((f) => Number(f.match(/^clip-(\d+)/)?.[1] ?? 0)));
    const n = Math.max(onDisk, this.issued.get(dir) ?? 0) + 1;
    this.issued.set(dir, n);
    return join(dir, `clip-${String(n).padStart(2, "0")}`);
  }

  async assemble({ project, voice_lines, ...rest }: Args<"assemble">) {
    const dir = projectDir(project);
    if (!voice_lines?.length) return assemble({ dir, ...rest });
    mkdirSync(dir, { recursive: true });
    const track = await voiceTrack(voice_lines, join(dir, `${rest.output_name.replace(/[^\w.-]+/g, "_")}-voice.wav`));
    const film = await assemble({ dir, ...rest, voiceover: track.file });
    return { ...film, voice: track };
  }

  transcribe = transcribeHere;
  caption_preview = captionPreviewHere;
  captions = captionsHere;
  presenter = presenterHere;
  caption_setup = captionSetupHere;

  // Everything already downloaded, newest project first, so the panel can show past work after a restart.
  async outputs() {
    if (!existsSync(OUTPUT_ROOT)) return { root: OUTPUT_ROOT, projects: [] };
    const media = /\.(mp4|webm|mov|gif|jpe?g|png|webp|m4a|mp3|wav|aiff?)$/i;
    const projects = readdirSync(OUTPUT_ROOT, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => {
        const dir = join(OUTPUT_ROOT, d.name);
        const files = readdirSync(dir)
          .filter((f) => media.test(f) && !f.endsWith("-lastframe.jpg"))
          .map((f) => ({ name: f, path: join(dir, f), kind: /\.(mp4|webm|mov)$/i.test(f) ? "video" : /\.(m4a|mp3|wav|aiff?)$/i.test(f) ? "audio" : "image", mtime: statSync(join(dir, f)).mtimeMs }))
          .sort((a, b) => a.name.localeCompare(b.name));
        return { name: d.name, dir, files, mtime: Math.max(0, ...files.map((f) => f.mtime)) };
      })
      .filter((p) => p.files.length)
      .sort((a, b) => b.mtime - a.mtime);
    return { root: OUTPUT_ROOT, projects };
  }

  private nextStem(output_dir: string, prefix: string): string {
    const onDisk = existsSync(output_dir) ? readdirSync(output_dir).map((f) => Number(f.match(new RegExp(`^${prefix}-(\\d+)`))?.[1] ?? 0)) : [];
    const queued = this.queue.list().filter((j) => j.params.output_dir === output_dir && j.params.file_stem.startsWith(prefix)).map((j) => Number(j.params.file_stem.match(/\d+/)?.[0] ?? 0));
    return `${prefix}-${String(Math.max(0, ...onDisk, ...queued) + 1).padStart(2, "0")}`;
  }

  async agent({ project, scenes, aspect_ratio, download_quality, references, scene_references, flow_project }: Args<"agent">) {
    const output_dir = projectDir(project);
    if (scene_references && scene_references.length !== scenes.length) {
      throw new Error(`scene_references has ${scene_references.length} entries for ${scenes.length} scenes; give one list per scene (empty for none).`);
    }
    const known = new Set((references ?? []).map((r) => r.name.toLowerCase()));
    const unknown = [...new Set((scene_references ?? []).flat().filter((n) => !known.has(n.toLowerCase())))];
    if (unknown.length) throw new Error(`scene_references names ${unknown.map((n) => `"${n}"`).join(", ")}, which is not in references.`);
    for (const r of references ?? []) {
      if (!r.image.startsWith("asset:") && !existsSync(r.image)) throw new Error(`Reference image not found: ${r.image}`);
    }
    const pinned = await this.pin(flow_project);
    const job = this.queue.add({
      flow_project: pinned,
      agent_refs: references?.length ? references : undefined,
      agent_scene_refs: references?.length ? scene_references : undefined,
      prompt: `Agent batch: ${scenes.length} images`,
      type: "image",
      max_credits: 0,
      aspect_ratio,
      download_quality,
      agent_scenes: scenes,
      output_dir,
      file_stem: this.nextStem(output_dir, "scene"),
    });
    return { output_dir, flow_project: pinned, jobs: [jobView(job)] };
  }

  async edit({ project, asset, prompt, download_quality, flow_project }: Args<"edit">) {
    const output_dir = projectDir(project);
    const pinned = await this.pin(flow_project);
    const job = this.queue.add({ prompt, type: "video", max_credits: 0, edit_asset: asset, download_quality, flow_project: pinned, output_dir, file_stem: this.nextStem(output_dir, "edit") });
    return { output_dir, flow_project: pinned, jobs: [jobView(job)] };
  }

  // Lengthens a clip with Flow's own Extend, which continues it seamlessly in the same tile. The prompt is framed the way
  // that worked in the user's own tests: "Continue the scene seamlessly for N seconds ... Keep the same ... style".
  async extend({ project, asset, prompt, seconds, max_credits, download_quality, flow_project }: Args<"extend">) {
    const output_dir = projectDir(project);
    const pinned = await this.pin(flow_project);
    const body = prompt.trim().replace(/\.?$/, ".");
    const opening = /^\s*continue\b/i.test(body) ? "" : `Continue the scene seamlessly for ${seconds} seconds, picking up exactly where the clip ends. `;
    const keep = /\b(keep|maintain)\b[^.]*\b(same|style|look)\b/i.test(body) ? "" : " Keep the same characters, look, style, lighting and camera as the clip so far.";
    const text = `NO SUBTITLES, NO CAPTIONS, NO TEXT OF ANY KIND ON SCREEN. ${opening}${body}${keep} NO TEXT ON SCREEN: never add subtitles, captions, titles, speech transcripts, words or letters anywhere in the picture, at any moment; any speech is heard only, never written.`;
    const job = this.queue.add({ prompt: text, type: "video", max_credits, duration: seconds, extend_asset: asset, download_quality, flow_project: pinned, output_dir, file_stem: this.nextStem(output_dir, "extend") });
    return { output_dir, flow_project: pinned, jobs: [jobView(job)] };
  }

  // Flow's composer takes a start frame OR a character, never both; agent mode takes both, so this goes that way.
  async continue_shot({ project, from_asset, prompt, attach, aspect_ratio, mode, download_quality, force, flow_project }: Args<"continue_shot">) {
    const pinned = await this.pin(flow_project);
    // A lost queue entry is not proof that nothing ran: when the owner process is replaced mid-job the job vanishes
    // while Flow carries on and charges for it. Re-running then spends twice, which is exactly what happened on
    // 2026-09-20. Flow's own grid is the only honest record, so ask it before starting another paid generation.
    // The look goes through the project's own tab and takes its turn there (it used to drive the tab unguarded, even
    // in the middle of a running job). When that tab is working, the look is made when this job starts instead.
    let guard = false;
    if (!force) {
      const assets = await this.onTab(pinned, () => listAssets()).catch((err: Error) => {
        if (err.message !== BUSY) throw err;
        guard = true;
        return [];
      });
      const echo = echoOf(from_asset, assets);
      if (echo) throw new Error(echo);
    }
    const output_dir = projectDir(project);
    const job = this.queue.add({
      prompt,
      type: "video",
      max_credits: 0,
      continue_from: from_asset,
      continue_guard: guard || undefined,
      attach,
      continue_mode: mode,
      aspect_ratio,
      download_quality,
      flow_project: pinned,
      output_dir,
      file_stem: this.nextStem(output_dir, "shot"),
    });
    return { output_dir, flow_project: pinned, jobs: [jobView(job)] };
  }

  // Moves a file or a project folder from the films folder to the system's bin - recoverable from there, never
  // erased. Anything outside the films folder is refused, so a bad path can never reach the rest of the Mac.
  async discard({ path }: Args<"discard">) {
    const target = resolve(path);
    // relative() works with either separator; a path that climbs out ("..") or lands on another drive is refused.
    const rel = relative(OUTPUT_ROOT, target);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new Error("Only things inside your films folder can be moved to the bin from here.");
    if (!existsSync(target)) throw new Error("That file is already gone.");
    return { trashed: target, to: moveToBin(target), bin: BIN };
  }

  async trash({ name, flow_project }: Args<"trash">) {
    return this.onTab(flow_project, () => trashAsset(name));
  }

  async new_project({ title, new_tab }: Args<"new_project">) {
    if (new_tab) {
      // Its own tab, so the projects already open keep theirs and can go on working (2026-12-28).
      const page = await newFlowTab();
      const made = await withFlowPage(page, () => createProject(title));
      return {
        ...made,
        flow_project: made.id,
        note: `This project is open in a tab of its own; the other tabs keep their projects. Pass flow_project "${made.id}" to work in it: it runs at the same time as the others. Characters belong to a project, so make them again here.`,
      };
    }
    return this.onTab(undefined, async () => {
      const made = await createProject(title);
      return {
        ...made,
        flow_project: made.id,
        note: "The default Flow tab now has this empty project open; work that names no flow_project goes into it. Jobs already queued stay with the project they were queued for. Characters belong to a project, so make them again here.",
      };
    });
  }

  async character(a: Args<"character">) {
    if (!a.image && !a.describe) throw new Error("Pass either `describe` (Flow draws the portrait) or `image`.");
    return this.onTab(a.flow_project, async () => {
      const made = await createCharacter(a);
      // Every scene quotes the saved description in its character lock, so a character made from a picture must not
      // inherit an older description saved under the same name: it described someone else (a "Maya" with a ponytail and
      // a mustard sweater, when the new picture showed loose hair and a grey tee).
      if (a.describe) rememberCharacter(a.name, a.describe);
      else if (a.look) rememberCharacter(a.name, a.look);
      else forgetCharacter(a.name);
      return { ...made, use_as: `asset:${a.name}` };
    });
  }

  async character_edit({ name, change, look, flow_project }: Args<"character_edit">) {
    return this.onTab(flow_project, async () => {
      const out = await editCharacter(name, change);
      // Every scene that references the character quotes this description in its character lock, so it has to describe
      // the NEW look - "deep navy coat" left in it would argue with a portrait whose coat is now red.
      if (look) rememberCharacter(name, look);
      else if (change) rememberCharacter(name, `${characterLook(name) ?? ""} Changed since, and this wins over anything above: ${change.replace(/[.\s]+$/, "")}`.trim());
      return { ...out, use_as: `asset:${name}` };
    });
  }

  async characters({ flow_project }: Args<"characters"> = {}) {
    return this.onTab(flow_project, async () => (await listCharacters()).map((name) => ({ name, use_as: `asset:${name}` })));
  }

  // Panel only: deliberately NOT registered as an MCP tool, so a key typed into Flow Studio never reaches Claude.
  async set_key({ key }: Args<"set_key">) {
    return saveGeminiKey(key);
  }

  voices = voicesHere;
  narrate = narrateHere;

  async techniques({ category }: Args<"techniques">) {
    return TECHNIQUES.filter((t) => !category || t.category === category);
  }
}

// Narration never touches Chrome, so it runs in whichever process gets the call. A client then never depends on the
// owner's code: Claude Desktop's own flow-mcp process can be a release behind until the user restarts the app.
export async function voicesHere() {
  // The panel words itself from these, so a PC never reads "this Mac".
  const place = { computer: COMPUTER, bin: BIN, platform: process.platform };
  return { kokoro: KOKORO_VOICES, kokoro_ready: kokoroReady(), kokoro_mb: KOKORO_MB, gemini: GEMINI_VOICES, gemini_ready: Boolean(geminiKey()), place };
}

export async function narrateHere({ project, text, voice, engine, speed, style }: Args<"narrate">) {
  const output_dir = projectDir(project);
  mkdirSync(output_dir, { recursive: true });
  const taken = readdirSync(output_dir).map((f) => Number(f.match(/^narration-(\d+)/)?.[1] ?? 0));
  const target = join(output_dir, `narration-${String(Math.max(0, ...taken) + 1).padStart(2, "0")}.m4a`);
  const line = text.trim();
  if (engine === "kokoro") {
    const v = voice ?? KOKORO_DEFAULT_VOICE;
    return { output_dir, credits: 0, engine, voice: v, ...(await speakWithKokoro(line, v, target, speed)) };
  }
  const v = voice ?? "Charon";
  try {
    return { output_dir, credits: 0, engine, voice: v, ...(await speakWithGemini(line, v, target, style)) };
  } catch (err) {
    // The free AI Studio tier has a daily limit. Running out of it should not stop the film: Kokoro records the line
    // now, and the note says how to get the Google voice back once the limit resets.
    const why = String((err as Error).message);
    if (!/\b429\b|quota|RESOURCE_EXHAUSTED|rate limit/i.test(why)) throw err;
    // The per-minute limit is waited out inside speakWithGemini; reaching here with it means Google kept refusing.
    const daily = !/per-minute limit/.test(why);
    const spoken = await speakWithKokoro(line, KOKORO_DEFAULT_VOICE, target);
    return {
      output_dir, credits: 0, engine: "kokoro", voice: KOKORO_DEFAULT_VOICE, fell_back_from: "gemini", ...spoken,
      note: daily
        ? `Google AI Studio's daily limit is used up, so this take was recorded with Kokoro (${KOKORO_DEFAULT_VOICE}) instead. Record it again with ${v} once the limit resets.`
        : `Google AI Studio kept refusing (per-minute limit) after waiting, so this take was recorded with Kokoro (${KOKORO_DEFAULT_VOICE}). Record it again with ${v} in a minute, one take at a time.`,
    };
  }
}

// Captions never touch Flow or its queue: whisper.cpp hears the words, a headless Chrome of its own draws them. So,
// like narration, they run in whichever process gets the call and never wait for the owner to be restarted.
export async function transcribeHere({ video, language, words }: Args<"transcribe">) {
  const t = await transcribe(video, language);
  return {
    text: t.text,
    word_count: t.words.length,
    language: t.language,
    model: t.model,
    ...(words ? { words: t.words.map((w) => ({ text: w.text, start: Number(w.start.toFixed(2)), end: Number(w.end.toFixed(2)) })) } : {}),
  };
}

export async function presenterHere({ project, ...a }: Args<"presenter">) {
  return presenter({ ...a, dir: projectDir(project) });
}

export async function captionPreviewHere(a: Args<"caption_preview">) {
  return previewCaptions(a.video, a);
}

export async function captionsHere({ project, ...a }: Args<"captions">) {
  // Save next to the video when it is already one of the user's films, otherwise in a Captions folder.
  const rel = relative(OUTPUT_ROOT, dirname(a.video));
  const inFilms = rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
  const dir = project ? projectDir(project) : inFilms ? dirname(a.video) : projectDir("Captions");
  mkdirSync(dir, { recursive: true });
  return burnCaptions(a.video, a, captionedName(dir, a.video));
}

export async function captionSetupHere() {
  return captionSetup();
}
