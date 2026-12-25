import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getVersion } from "@tauri-apps/api/app";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import temml from "temml";
import notices from "./third-party-notices.txt?raw";
import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from "pdfjs-dist";

// a word a course fix changed. start and end count characters in the line's text
type WordFix = { start: number; end: number; heard: string };

type Segment = {
  start_ms: number;
  end_ms: number;
  text: string;
  pause_before_ms: number;
  fixes?: WordFix[];
  hidden?: boolean;
  not_exam?: boolean;
  unsure?: Unsure[];
};

// a word whisper wasn't sure about, and what the other model heard there
type Unsure = { start: number; end: number; options?: string[] };

type MarkedRange = {
  first_line: number;
  last_line: number;
  mark_ms: number;
};

type Transcript = {
  title?: string | null;
  lines: Segment[];
  marks: MarkedRange[];
};

type StoppedRecording = {
  path: string;
  marks: number[];
  // already done if it was transcribed during the recording
  transcript: Transcript | null;
};

// a course or a folder. path is like "Calculus 2" or "Calculus 2/Homework"
type Place = { path: string; name: string; course: boolean };

type LectureSummary = {
  path: string;
  title: string | null;
  folder: string | null;
  // when the class was: a class date you set, or when it was recorded or added
  recorded_at: number;
  class_date_set: boolean;
  duration_ms: number;
  preview: string;
  mark_count: number;
};

type SearchHit = {
  path: string;
  recorded_at: number;
  line_index: number;
  start_ms: number;
  text: string;
};

const recordButton = document.querySelector<HTMLButtonElement>("#record")!;
const buttonLabel = recordButton.querySelector<HTMLElement>(".label")!;
const markButton = document.querySelector<HTMLButtonElement>("#mark")!;
const timer = document.querySelector<HTMLElement>("#timer")!;
const statusText = document.querySelector<HTMLElement>("#status")!;
const progressText = document.querySelector<HTMLElement>("#progress")!;
const playback = document.querySelector<HTMLElement>("#playback")!;
const lectureTitle = document.querySelector<HTMLElement>("#lecture-title")!;
const lectureWhen = document.querySelector<HTMLElement>("#lecture-when")!;
const exportButton = document.querySelector<HTMLButtonElement>("#export")!;
const retranscribeButton = document.querySelector<HTMLButtonElement>("#retranscribe")!;
const editListButton = document.querySelector<HTMLButtonElement>("#edit-list")!;
const recordIntoLabel = document.querySelector<HTMLElement>("#record-into-label")!;
const recordInto = document.querySelector<HTMLSelectElement>("#record-into")!;
const importButton = document.querySelector<HTMLButtonElement>("#import")!;
// shown under Record until the first lecture, then it lives in About
const recordPolicy = document.querySelector<HTMLElement>("#record-policy")!;
const coursePage = document.querySelector<HTMLElement>("#course-page")!;
const courseName = document.querySelector<HTMLElement>("#course-name")!;
const courseBack = document.querySelector<HTMLButtonElement>("#course-back")!;
const courseSubject = document.querySelector<HTMLSelectElement>("#course-subject")!;
const wordForm = document.querySelector<HTMLFormElement>("#word-form")!;
const wordInput = document.querySelector<HTMLInputElement>("#word-input")!;
const heardInput = document.querySelector<HTMLInputElement>("#heard-input")!;
const wordList = document.querySelector<HTMLUListElement>("#word-list")!;
const courseStatus = document.querySelector<HTMLElement>("#course-status")!;
const editBar = document.querySelector<HTMLElement>("#edit-bar")!;
const newFolderButton = document.querySelector<HTMLButtonElement>("#new-folder")!;
const newCourseButton = document.querySelector<HTMLButtonElement>("#new-course")!;
const player = document.querySelector<HTMLAudioElement>("#player")!;
const transcriptList = document.querySelector<HTMLOListElement>("#transcript")!;
const playButton = document.querySelector<HTMLButtonElement>("#play")!;
const backButton = document.querySelector<HTMLButtonElement>("#back")!;
const forwardButton = document.querySelector<HTMLButtonElement>("#forward")!;
const scrubber = document.querySelector<HTMLInputElement>("#scrub")!;
const scrubMarks = document.querySelector<HTMLElement>("#scrub-marks")!;
const currentTimeText = document.querySelector<HTMLElement>("#current-time")!;
const totalTimeText = document.querySelector<HTMLElement>("#total-time")!;
const speedButton = document.querySelector<HTMLButtonElement>("#speed")!;
const searchInput = document.querySelector<HTMLInputElement>("#search")!;
const lectureList = document.querySelector<HTMLUListElement>("#lecture-list")!;
const searchResults = document.querySelector<HTMLUListElement>("#search-results")!;
const sidebarEmpty = document.querySelector<HTMLElement>("#sidebar-empty")!;
const layout = document.querySelector<HTMLElement>("#layout")!;
const collapseButton = document.querySelector<HTMLButtonElement>("#collapse")!;
const expandButton = document.querySelector<HTMLButtonElement>("#expand")!;
const meter = document.querySelector<HTMLElement>("#meter")!;
const recorder = document.querySelector<HTMLElement>("#recorder")!;
const setup = document.querySelector<HTMLElement>("#setup")!;
const setupTitle = document.querySelector<HTMLElement>("#setup-title")!;
const setupText = document.querySelector<HTMLElement>("#setup-text")!;
const WELCOME_TEXT = setupText.textContent?.replace(/\s+/g, " ").trim() ?? "";
const modelChoices = document.querySelectorAll<HTMLButtonElement>(".model-choice");
const downloadButton = document.querySelector<HTMLButtonElement>("#download")!;
const setupBackButton = document.querySelector<HTMLButtonElement>("#setup-back")!;
const downloadProgress = document.querySelector<HTMLElement>("#download-progress")!;
const downloadAmount = document.querySelector<HTMLElement>("#download-amount")!;
const downloadFill = document.querySelector<HTMLElement>("#download-fill")!;
const setupError = document.querySelector<HTMLElement>("#setup-error")!;
const modelButton = document.querySelector<HTMLButtonElement>("#model-button")!;

let startTime = 0;
let timerInterval: number | undefined;
let markCount = 0;
let audioContext: AudioContext | undefined;
let segments: Segment[] = [];
let lineButtons: HTMLButtonElement[] = [];
let markStarts: number[] = [];

let scrubbing = false;
let speedIndex = 0;
const playbackSpeeds = [1, 1.25, 1.5, 1.75, 2, 0.75];
let currentLine = -1;
let currentPath = "";
let searchTimeout: number | undefined;
let meterInterval: number | undefined;
const meterBars: HTMLSpanElement[] = [];

// turns milliseconds into 03:25 (or 1:03:25 once it passes an hour)
// "0:38", "8:07", "1:02:15"
function formatTime(milliseconds: number) {
  const totalSeconds = Math.max(0, Math.floor(milliseconds / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor(totalSeconds / 60) % 60;
  const seconds = String(totalSeconds % 60).padStart(2, "0");
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}` : `${minutes}:${seconds}`;
}

// "8 min", "1 hr 12 min", or "40 sec" for a really short one
function formatLength(milliseconds: number) {
  const totalSeconds = Math.max(1, Math.round(milliseconds / 1000));
  if (totalSeconds < 60) return `${totalSeconds} sec`;
  const totalMinutes = Math.round(totalSeconds / 60);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return `${minutes} min`;
  return minutes === 0 ? `${hours} hr` : `${hours} hr ${minutes} min`;
}

// recordings are named by when they started, e.g. "Sat, Nov 14, 11:47 PM"
function formatDate(unixSeconds: number) {
  const when = new Date(unixSeconds * 1000);
  return when.toLocaleString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    // another year says so, or January 2019 looks like this January
    ...(when.getFullYear() !== new Date().getFullYear() ? { year: "numeric" } : {}),
    hour: "numeric",
    minute: "2-digit",
  });
}

// when its class was: the class date you set, or when it was recorded or added
function whenWasClass(path: string) {
  return allLectures.find((lecture) => lecture.path === path)?.recorded_at ?? recordedAtFromPath(path);
}

// the lecture-123 part of the path is the start time
function recordedAtFromPath(path: string) {
  const match = path.match(/lecture-(\d+)\.wav$/);
  return match ? Number(match[1]) : 0;
}

function setRecording(isRecording: boolean) {
  silentSince = 0;
  micWarningShowing = false;
  micLost = false;
  micPickedUp = 0;
  statusText.classList.remove("warning");
  document.body.classList.toggle("recording-active", isRecording);
  recordButton.classList.toggle("recording", isRecording);
  recordButton.setAttribute("aria-pressed", String(isRecording));
  buttonLabel.textContent = isRecording ? "Stop" : "Record";
  markButton.hidden = !isRecording;
  importButton.hidden = isRecording;
  if (isRecording) recordPolicy.hidden = true;
  recordInto.disabled = isRecording;

  if (isRecording) {
    meterInterval = setInterval(updateMeter, 70);
  } else {
    clearInterval(meterInterval);
    for (const bar of meterBars) bar.style.transform = "";
    // the next recording starts from 0:00, not from where this one ended
    timer.textContent = "0:00";
  }
  drawTimeline();
}

// --- level meter ---
// bars scroll left, newest level on the right

for (let i = 0; i < 26; i++) {
  const bar = document.createElement("span");
  meter.append(bar);
  meterBars.push(bar);
}

// if the mic hands over pure silence for this long, something's wrong (muted, unplugged,
// or macOS stopped giving the app the mic). a quiet room still has a little noise in it
const SILENT_WARNING_MS = 8000;
let silentSince = 0;
let micWarningShowing = false;

function checkForSilence(level: number) {
  if (level > 0.0005) {
    silentSince = 0;
    if (micWarningShowing) {
      micWarningShowing = false;
      statusText.classList.remove("warning");
      statusText.textContent = "Recording. Press ⌥⌘M anytime to mark a moment";
    }
    return;
  }

  silentSince ||= Date.now();
  if (!micWarningShowing && Date.now() - silentSince > SILENT_WARNING_MS) {
    micWarningShowing = true;
    statusText.classList.add("warning");
    statusText.textContent =
      "Lecture isn't hearing anything. Check your microphone in System Settings → Sound, and that this app is allowed in Privacy & Security → Microphone";
  }
}

// the mic went away (unplugged, headphones died). the app looks for another one by itself and
// fills the gap with silence, this just says so
type MicState = { lost: boolean; name: string; picked_up: number; missed_secs: number };
let micLost = false;
let micPickedUp = 0;
let micAskedAt = 0;
const MIC_GONE = "Your microphone disconnected. Plug one in, or Lecture switches to another one as soon as it can. Everything so far is safe";

async function checkMic() {
  if (Date.now() - micAskedAt < 1000) return;
  micAskedAt = Date.now();
  const mic = await invoke<MicState | null>("mic_state").catch(() => null);
  if (!mic || !recordButton.classList.contains("recording")) return;
  // a mark says "Marked…" on the same line, so the warning comes back after a few seconds
  if (mic.lost && micLost && statusText.textContent !== MIC_GONE && Date.now() - messageSetAt > 4000) statusText.textContent = MIC_GONE;
  if (mic.lost && !micLost) {
    micLost = true;
    micWarningShowing = false;
    statusText.classList.add("warning");
    statusText.textContent = MIC_GONE;
    // pages without that line get a note instead of both
    if (statusText.offsetParent === null) showToast("Your microphone disconnected. Looking for another one…", 8000);
  } else if (!mic.lost && mic.picked_up > micPickedUp) {
    micLost = false;
    micPickedUp = mic.picked_up;
    silentSince = 0;
    statusText.classList.remove("warning");
    const missed = mic.missed_secs > 0 ? `. About ${countOf(mic.missed_secs, "second")} went unheard` : "";
    const words = `Recording again, from ${mic.name}${missed}`;
    statusText.textContent = words;
    if (statusText.offsetParent === null) showToast(words, 8000);
  }
}

async function updateMeter() {
  const level = await invoke<number>("mic_level");
  checkMic();
  if (!micLost) checkForSilence(level);
  // square root so quiet speech still moves the bars
  const height = Math.max(0.08, Math.min(1, Math.sqrt(level) * 1.3));

  for (let i = 0; i < meterBars.length - 1; i++) {
    meterBars[i].style.transform = meterBars[i + 1].style.transform;
  }
  meterBars[meterBars.length - 1].style.transform = `scaleY(${height})`;
  rememberLoudness(height);
}

// --- the timeline on the Record page ---
// the whole class so far, drawn on a canvas so it glides along instead of hopping every second.
// loudness is kept a quarter second at a time on every page, but it only draws while you're looking

const recWave = document.querySelector<HTMLElement>("#rec-wave")!;
const recTicks = document.querySelector<HTMLElement>("#rec-ticks")!;
const recTimeline = document.querySelector<HTMLElement>("#rec-timeline")!;
const recMarks = document.querySelector<HTMLElement>("#rec-marks")!;
const recMarksCount = document.querySelector<HTMLElement>("#rec-marks-count")!;
const waveCanvas = document.createElement("canvas");
waveCanvas.className = "rec-canvas";
recWave.prepend(waveCanvas);

const BUCKET_MS = 250;
// the first 5 minutes fill the strip as they happen. after that the whole class squeezes to fit
const SHORTEST_TIMELINE_MS = 5 * 60 * 1000;
// a thin bar every 3 pixels, like a voice memo
const BAR_PITCH = 3;
const BAR_WIDTH = 2;
// the last few seconds are brighter so you can see where now is
const RECENT_MS = 8000;
// marks closer than this many pixels share one time label
const LABEL_ROOM = 56;
// how long a new mark lights up its spot
const MARK_FLASH_MS = 1400;
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)");

type TimelineMark = { ms: number; addedAt: number; pin: HTMLElement };
let loudness: number[] = [];
let marksThisRecording: TimelineMark[] = [];
let timelineFrame = 0;
let lastFrameAt = 0;
let lastTicksAt = 0;
let waveColors = readWaveColors();

function readWaveColors() {
  const style = getComputedStyle(document.documentElement);
  const color = (name: string) => style.getPropertyValue(name).trim();
  return { accent: color("--accent"), hot: color("--accent-hot"), mark: color("--mark"), future: color("--line-strong") };
}
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
  waveColors = readWaveColors();
});

function startTimeline() {
  loudness = [];
  for (const mark of marksThisRecording) mark.pin.remove();
  marksThisRecording = [];
  showMarkCount();
  drawTimeline();
}

function rememberLoudness(height: number) {
  if (!startTime) return;
  const bucket = Math.floor((Date.now() - startTime) / BUCKET_MS);
  // a slow mic call can skip a bit, so the gap gets filled with quiet instead of shifting everything
  while (loudness.length <= bucket) loudness.push(0);
  loudness[bucket] = Math.max(loudness[bucket], height);
}

function showMarkCount() {
  const count = marksThisRecording.length;
  recMarks.hidden = count === 0;
  recMarksCount.textContent = `${count} ${count === 1 ? "mark" : "marks"}`;
}

function addTimelineMark(ms: number) {
  const pin = document.createElement("span");
  pin.className = "rec-pin new";
  pin.append(makeText("span", "rec-pin-time", clockTime(ms)));
  recWave.append(pin);
  setTimeout(() => pin.classList.remove("new"), 900);
  marksThisRecording.push({ ms, addedAt: Date.now(), pin });
  showMarkCount();
  if (page === "record") paintTimeline();
}

// starts or stops the drawing to match what's going on
function drawTimeline() {
  const recording = recordButton.classList.contains("recording");
  recTimeline.classList.toggle("empty", !recording);
  if (!recording) {
    cancelAnimationFrame(timelineFrame);
    timelineFrame = 0;
    for (const mark of marksThisRecording) mark.pin.remove();
    marksThisRecording = [];
    showMarkCount();
    recTicks.replaceChildren();
    return;
  }
  if (page !== "record") {
    cancelAnimationFrame(timelineFrame);
    timelineFrame = 0;
    return;
  }
  paintTimeline();
  if (!timelineFrame) timelineFrame = requestAnimationFrame(timelineLoop);
}

// about 30 times a second is smooth enough and easy on the battery for a 2 hour class
function timelineLoop(now: number) {
  timelineFrame = requestAnimationFrame(timelineLoop);
  if (now - lastFrameAt < 33) return;
  lastFrameAt = now;
  paintTimeline();
}

function paintTimeline() {
  const width = recWave.clientWidth;
  const height = recWave.clientHeight;
  if (!width || !height) return;
  // sized for the screen it's on, so it stays sharp moving between a Retina and a regular display
  const ratio = window.devicePixelRatio || 1;
  if (waveCanvas.width !== Math.round(width * ratio) || waveCanvas.height !== Math.round(height * ratio)) {
    waveCanvas.width = Math.round(width * ratio);
    waveCanvas.height = Math.round(height * ratio);
  }
  const draw = waveCanvas.getContext("2d");
  if (!draw) return;
  draw.setTransform(ratio, 0, 0, ratio, 0, 0);
  draw.clearRect(0, 0, width, height);

  const timeNow = Date.now();
  const elapsed = Math.max(1, timeNow - startTime);
  const span = Math.max(elapsed, SHORTEST_TIMELINE_MS);
  const columns = Math.max(1, Math.floor((width - BAR_WIDTH) / BAR_PITCH) + 1);
  const msPerColumn = span / columns;
  const pixelsPerMs = ((columns - 1) * BAR_PITCH) / span;
  const nowX = elapsed * pixelsPerMs;
  const middle = height / 2;
  // bars this close to a mark take the mark's color, so marks stand out even zoomed way out
  const markReach = Math.max(2500, msPerColumn);

  for (let column = 0; column < columns; column++) {
    const fromMs = column * msPerColumn;
    if (fromMs >= elapsed) break;
    const toMs = Math.min(elapsed, fromMs + msPerColumn);
    let loudest = 0;
    for (let bucket = Math.floor(fromMs / BUCKET_MS); bucket * BUCKET_MS < toMs && bucket < loudness.length; bucket++) {
      loudest = Math.max(loudest, loudness[bucket]);
    }
    const barHeight = Math.max(3, loudest * height);
    const x = column * BAR_PITCH;
    const centerMs = (fromMs + toMs) / 2;
    if (marksThisRecording.some((mark) => Math.abs(mark.ms - centerMs) <= markReach)) {
      draw.fillStyle = waveColors.mark;
      draw.globalAlpha = 0.95;
    } else if (elapsed - toMs < RECENT_MS) {
      draw.fillStyle = waveColors.hot;
      draw.globalAlpha = 1;
    } else {
      // older parts of the class fade back a little
      draw.fillStyle = waveColors.accent;
      draw.globalAlpha = 0.35 + 0.45 * (x / Math.max(1, nowX));
    }
    draw.beginPath();
    draw.roundRect(x, middle - barHeight / 2, BAR_WIDTH, barHeight, 1);
    draw.fill();
  }

  // the rest of the strip is a dotted line waiting to be filled
  draw.fillStyle = waveColors.future;
  draw.globalAlpha = 0.7;
  for (let x = Math.ceil((nowX + 8) / 6) * 6; x < width; x += 6) draw.fillRect(x, middle - 0.75, 2, 1.5);

  // a new mark lights up its spot for a moment
  if (!reduceMotion.matches) {
    for (const mark of marksThisRecording) {
      const age = timeNow - mark.addedAt;
      if (age > MARK_FLASH_MS) continue;
      draw.fillStyle = waveColors.mark;
      draw.globalAlpha = 0.22 * (1 - age / MARK_FLASH_MS);
      draw.fillRect(mark.ms * pixelsPerMs - 14, 0, 28, height);
    }
  }

  // now
  draw.globalAlpha = 1;
  draw.fillStyle = waveColors.hot;
  draw.shadowColor = waveColors.accent;
  draw.shadowBlur = 10;
  draw.fillRect(nowX - 1, 0, 2, height);
  draw.shadowBlur = 0;

  // the pins. marks too close together share the first one's label, which counts them ("6:41 +2")
  let labelled: TimelineMark | null = null;
  let labelledX = -Infinity;
  let together = 0;
  const showTogether = () => {
    if (!labelled) return;
    const text = together > 0 ? `${clockTime(labelled.ms)} +${together}` : clockTime(labelled.ms);
    const label = labelled.pin.querySelector(".rec-pin-time")!;
    if (label.textContent !== text) label.textContent = text;
  };
  for (const mark of [...marksThisRecording].sort((a, b) => a.ms - b.ms)) {
    const x = mark.ms * pixelsPerMs;
    mark.pin.style.transform = `translateX(${x}px)`;
    const crowded = x - labelledX < LABEL_ROOM;
    mark.pin.classList.toggle("crowded", crowded);
    if (crowded) {
      together++;
    } else {
      showTogether();
      labelled = mark;
      labelledX = x;
      together = 0;
    }
  }
  showTogether();

  if (performance.now() - lastTicksAt > 250) {
    lastTicksAt = performance.now();
    drawTicks(elapsed, span, pixelsPerMs);
  }
}

// time along the bottom: every 1, 5, 10, 15, 30 or 60 minutes, whatever fits about five labels
function drawTicks(elapsed: number, span: number, pixelsPerMs: number) {
  const minutes = span / 60000;
  const step = [1, 5, 10, 15, 30, 60].find((each) => minutes / each <= 6) ?? 60;
  const nowX = elapsed * pixelsPerMs;
  const ticks: HTMLElement[] = [];
  for (let at = 0; at * 60000 < elapsed; at += step) {
    const x = at * 60000 * pixelsPerMs;
    // the label right before now would bump into "now"
    if (at > 0 && nowX - x < 60) break;
    const tick = makeText("span", "rec-tick", clockTime(at * 60000));
    tick.style.left = `${x}px`;
    ticks.push(tick);
  }
  const now = makeText("span", "rec-tick now", "now");
  now.style.left = `${nowX}px`;
  ticks.push(now);
  recTicks.replaceChildren(...ticks);
}

// --- recorder size ---
// while you're reading a lecture the recorder shrinks to one line at the top,
// so the transcript gets the room. recording makes it big again

function updateRecorderSize() {
  const reviewing = !playback.hidden && page === "lectures";
  document.body.classList.toggle("reviewing", reviewing);
  noLecture.hidden = !(page === "lectures" && playback.hidden && coursePage.hidden && setup.hidden);
}

new MutationObserver(updateRecorderSize).observe(playback, { attributes: true, attributeFilter: ["hidden"] });
new MutationObserver(updateRecorderSize).observe(recordButton, { attributes: true, attributeFilter: ["class"] });

// --- pages: Lectures, Flashcards, and Record (the REC button) ---
// the lecture that's open stays open while you go to another page

type Page = "home" | "lectures" | "cards" | "record" | "tests" | "focus";
let page: Page = "home";
const noLecture = document.querySelector<HTMLElement>("#no-lecture")!;
const decksPage = document.querySelector<HTMLElement>("#decks-page")!;
const homePage = document.querySelector<HTMLElement>("#home-page")!;
const testsPage = document.querySelector<HTMLElement>("#tests-page")!;
const focusPage = document.querySelector<HTMLElement>("#focus-page")!;
const pageTabs = [...document.querySelectorAll<HTMLButtonElement>(".page-tab")];
const recButton = document.querySelector<HTMLButtonElement>("#rec-button")!;
const recLabel = document.querySelector<HTMLElement>("#rec-label")!;
const topRec = document.querySelector<HTMLButtonElement>("#top-rec")!;
const topRecLabel = document.querySelector<HTMLElement>("#top-rec-label")!;
const topMark = document.querySelector<HTMLButtonElement>("#top-mark")!;

// Mark sits next to REC while recording, except on the Record page, which has its own
function showTopMark() {
  topMark.hidden = !recordButton.classList.contains("recording") || page === "record";
}

topMark.addEventListener("click", () => markButton.click());

function setPage(next: Page) {
  // a slide opened big belongs to the lecture, so leaving the page closes it
  // (a recording finishing or an import can switch pages while it's open)
  const full = document.querySelector<HTMLElement>("#slide-full");
  if (full && !full.hidden) closeFullSlide();
  const changing = next !== page;
  page = next;
  document.body.dataset.page = next;
  if (changing) carryMessageToPage();
  for (const tab of pageTabs) {
    if (tab.dataset.page === next) tab.setAttribute("aria-current", "page");
    else tab.removeAttribute("aria-current");
  }
  recButton.classList.toggle("on", next === "record");
  topRec.classList.toggle("on", next === "record");
  // the model screen and a course page close when you go somewhere else
  if (!setup.hidden && modelStatus?.current) hideSetup();
  if (next !== "lectures" && !coursePage.hidden) closeCourse();
  decksPage.hidden = next !== "cards";
  if (next === "cards") drawDecks();
  homePage.hidden = next !== "home";
  if (next === "home") drawHome();
  testsPage.hidden = next !== "tests";
  if (next === "tests") drawTests();
  focusPage.hidden = next !== "focus";
  if (next === "focus") drawFocus();
  if (next === "record") drawTimeline();
  updateRecorderSize();
  updateBackToPlaying();
  showTopMark();
}

for (const tab of pageTabs) {
  tab.addEventListener("click", () => setPage(tab.dataset.page as Page));
  // the page Lecture opens on is lit from the start
  if (tab.dataset.page === page) tab.setAttribute("aria-current", "page");
}
recButton.addEventListener("click", () => setPage("record"));
topRec.addEventListener("click", () => setPage("record"));

// the record buttons show the time while it's recording, on any page
function showRecording() {
  const live = recordButton.classList.contains("recording");
  recButton.classList.toggle("live", live);
  recLabel.textContent = live ? `Recording · ${timer.textContent}` : "Record a lecture";
  topRec.classList.toggle("live", live);
  topRecLabel.textContent = live ? `REC ${timer.textContent}` : "REC";
}
new MutationObserver(showRecording).observe(timer, { childList: true, characterData: true, subtree: true });
new MutationObserver(() => {
  showRecording();
  showTopMark();
}).observe(recordButton, { attributes: true, attributeFilter: ["class"] });

// opening a lecture from the list, a search or a course goes to the Lectures page
function openFromList(path: string, jumpToLine?: number) {
  // there's no Lectures tab anymore, so clicking the open lecture from another page just goes
  // back to it, still playing where it was, instead of loading it again
  if (path === currentPath && jumpToLine === undefined && page !== "lectures" && coursePage.hidden && setup.hidden) {
    setPage("lectures");
    return Promise.resolve();
  }
  // the deck you were studying belongs to the old lecture
  studying = false;
  setPage("lectures");
  return openLecture(path, jumpToLine);
}

// --- Home: where you left off, the next exam, the newest lectures ---

const homeTitle = document.querySelector<HTMLElement>("#home-title")!;
const homeContinue = document.querySelector<HTMLElement>("#home-continue")!;
const homeExam = document.querySelector<HTMLElement>("#home-exam")!;
const homeRecent = document.querySelector<HTMLElement>("#home-recent")!;
const toast = document.querySelector<HTMLElement>("#toast")!;
let toastTimer = 0;
let homeDrawn = 0;

// a short note at the bottom that goes away by itself
function showToast(text: string, milliseconds = 2600) {
  toast.textContent = text;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (toast.hidden = true), milliseconds);
}

// --- the line under Record: what's going on right now ---
// the Record page's "Press Record when class starts" isn't news anywhere else, so other pages
// leave it out. a message that's done ("Moved to the Trash", "Exported…") goes back to the
// usual line after a few seconds. before (Dec 17) it stayed until something else replaced it,
// so it followed you from page to page. on Home, Practice tests and Focus topics it shows as
// a note at the bottom instead of over the page

const IDLE_LINE = "Press Record when class starts. ⌥⌘M marks a moment from any app.";
const RECORDING_LINE = "Recording. Press ⌥⌘M anytime to mark a moment";
// how long a finished message stays
const MESSAGE_MS = 8000;
let messageTimer = 0;
let messageSetAt = 0;

// something is still happening, so its words stay up: recording is fine to fade back to its
// own line, but transcribing, importing and the mic warning aren't
function statusIsBusy() {
  const text = statusText.textContent ?? "";
  return (
    statusText.classList.contains("warning") ||
    !transcribeBar.hidden ||
    importing ||
    /(\.\.\.|…)$/.test(text.trim())
  );
}

function statusIsUsualLine() {
  const text = statusText.textContent ?? "";
  return text === "" || text === IDLE_LINE || text === RECORDING_LINE || /Press Record when class starts/.test(text);
}

function backToUsualLine() {
  statusText.textContent = recordButton.classList.contains("recording") ? RECORDING_LINE : IDLE_LINE;
}

// pages where the line sits over the page itself
function messagesAsNotes() {
  return page === "home" || page === "tests" || page === "focus";
}

new MutationObserver(() => {
  const text = statusText.textContent ?? "";
  statusText.classList.toggle("hint", /Press Record when class starts/.test(text));
  clearTimeout(messageTimer);
  if (statusIsUsualLine()) {
    statusText.classList.remove("as-note");
    return;
  }
  messageSetAt = Date.now();
  const busy = statusIsBusy();
  statusText.classList.toggle("as-note", !busy && messagesAsNotes());
  if (!busy && messagesAsNotes()) showToast(text, 5000);
  messageTimer = window.setTimeout(() => {
    if ((statusText.textContent ?? "") === text && !statusIsBusy()) backToUsualLine();
  }, MESSAGE_MS);
}).observe(statusText, { childList: true, characterData: true, subtree: true });
statusText.classList.toggle("hint", /Press Record when class starts/.test(statusText.textContent ?? ""));

// going to another page: a finished message from a moment ago comes along as a note, an older
// one is already done
function carryMessageToPage() {
  if (statusIsUsualLine() || statusIsBusy()) return;
  const text = statusText.textContent ?? "";
  if (Date.now() - messageSetAt < 3000) {
    // just said, like "Transcript ready" as a finished recording opens its lecture. the
    // Lectures and Record pages show the line, it fades there on its own
    if (!messagesAsNotes()) return;
    showToast(text, 4000);
  }
  backToUsualLine();
}

// for the buttons that are there but don't do anything yet
function notReadyYet() {
  showToast("Not ready yet, coming in 1.0");
}


// the last lecture you opened, by file name like the listening spots, so moving it doesn't lose it
function rememberLastLecture(path: string) {
  try {
    localStorage.setItem("lastLecture", path.slice(path.lastIndexOf("/") + 1));
  } catch {
    // nowhere to keep it, Home shows the newest lecture instead
  }
}

function lastLecture() {
  let file = "";
  try {
    file = localStorage.getItem("lastLecture") ?? "";
  } catch {
    // same as never having opened one
  }
  return file ? allLectures.find((lecture) => lecture.path.endsWith(`/${file}`)) : undefined;
}

function newestFirst() {
  return [...allLectures].sort((a, b) => b.recorded_at - a.recorded_at);
}

function makeButton(text: string, className: string, onClick: () => void) {
  const made = document.createElement("button");
  made.type = "button";
  made.className = className;
  made.textContent = text;
  made.addEventListener("click", onClick);
  return made;
}

function makeText(tag: string, className: string, text: string) {
  const made = document.createElement(tag);
  made.className = className;
  made.textContent = text;
  return made;
}

// "0:38", "8:07", "1:02:15" for a spot in a lecture
function clockTime(milliseconds: number) {
  const total = Math.max(0, Math.floor(milliseconds / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, "0");
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}` : `${minutes}:${seconds}`;
}

// what Pro made for a lecture. nothing at all without Pro, or if it can't tell
async function whatsReady(path: string) {
  const [cards, notes, slides] = await Promise.all([
    proNames ? invoke<Card[] | null>("plugin:lecture-pro|lecture_flashcards", { path }).catch(() => null) : null,
    proNames ? invoke<LectureNotes>("plugin:lecture-pro|lecture_notes", { path }).catch(() => null) : null,
    invoke<string | null>("lecture_slides", { path }).catch(() => null),
  ]);
  return { cards: cards?.length ?? 0, notes: Boolean(notes?.short || notes?.step_by_step), slides: Boolean(slides) };
}

// play it from where you stopped
async function resumeLecture(path: string) {
  await openFromList(path);
  if (currentPath !== path) return;
  // a fresh load seeks to the saved spot once it knows the length, so it plays after that
  if (player.readyState >= 1) player.play().catch(() => {});
  else player.addEventListener("loadedmetadata", () => player.play().catch(() => {}), { once: true });
}

async function readNotes(path: string) {
  await openFromList(path);
  if (currentPath === path) showView("notes");
}

// the list redraws a lot while Pro is working, and Home reads a few things for each lecture,
// so a burst of redraws becomes one
let homeSoon = 0;
function drawHomeSoon() {
  clearTimeout(homeSoon);
  homeSoon = window.setTimeout(drawHome, 400);
}

function studyFromHome(lecture: LectureSummary) {
  setPage("cards");
  studyDeck(lecture);
}

async function drawHome() {
  const drawing = ++homeDrawn;
  const newest = newestFirst();
  const last = lastLecture();
  const pick = last ?? newest[0];
  homeTitle.textContent = last ? "Pick up where you left off" : allLectures.length ? "Your newest lecture" : "Welcome to Lecture";

  // the lectures under the top card, the one up top isn't repeated
  const recent = newest.filter((lecture) => lecture !== pick).slice(0, 6);
  const ready = await Promise.all([pick, ...recent].map((lecture) => (lecture ? whatsReady(lecture.path) : null)));
  if (drawing !== homeDrawn || page !== "home") return;

  drawContinue(pick, ready[0]);
  drawRecent(recent, ready.slice(1));
  drawNextExam();
}

function drawContinue(lecture: LectureSummary | undefined, ready: Awaited<ReturnType<typeof whatsReady>> | null) {
  homeContinue.replaceChildren();
  if (!lecture) {
    homeContinue.append(
      makeText("h2", "home-card-title", "Record your first lecture"),
      makeText("p", "home-card-meta", "Press Record a lecture when class starts, or bring in a recording you already have."),
    );
    const actions = document.createElement("div");
    actions.className = "home-actions";
    actions.append(
      makeButton("Record a lecture", "home-button primary", () => setPage("record")),
      makeButton("Import a recording", "home-button", () => importButton.click()),
    );
    homeContinue.append(actions);
    return;
  }

  const spot = savedSpot(lecture.path);
  const length = lecture.duration_ms / 1000;
  const meta = [spot > 0 ? `Stopped at ${clockTime(spot * 1000)} of ${clockTime(lecture.duration_ms)}` : lectureDetails(lecture)];
  if (ready?.notes) meta.push("Notes ready");
  if (ready?.cards) meta.push(countOf(ready.cards, "flashcard"));

  homeContinue.append(
    makeText("span", "home-where", lecture.folder ? placeLabel(lecture.folder) : "Lectures"),
    makeText("h2", "home-card-title", lectureName(lecture)),
    makeText("p", "home-card-meta", meta.join(" · ")),
  );
  // how far in you are, the same orange as the player
  const bar = document.createElement("div");
  bar.className = "home-progress";
  const fill = document.createElement("span");
  fill.style.width = `${length > 0 ? Math.min(100, (spot / length) * 100) : 0}%`;
  bar.append(fill);
  homeContinue.append(bar);

  const actions = document.createElement("div");
  actions.className = "home-actions";
  actions.append(makeButton(spot > 0 ? "Resume" : "Play", "home-button primary", () => resumeLecture(lecture.path)));
  if (ready?.notes) actions.append(makeButton("Read the notes", "home-button", () => readNotes(lecture.path)));
  if (ready?.cards) actions.append(makeButton(`Study ${countOf(ready.cards, "card")}`, "home-button", () => studyFromHome(lecture)));
  homeContinue.append(actions);
}

function drawRecent(lectures: LectureSummary[], ready: (Awaited<ReturnType<typeof whatsReady>> | null)[]) {
  homeRecent.replaceChildren();
  homeRecent.previousElementSibling!.toggleAttribute("hidden", lectures.length === 0);
  lectures.forEach((lecture, index) => {
    const card = document.createElement("button");
    card.type = "button";
    card.className = "home-lecture";
    card.append(
      makeText("span", "home-where", lecture.folder ? placeLabel(lecture.folder) : "Lectures"),
      makeText("span", "home-lecture-title", lectureName(lecture)),
      makeText("span", "home-card-meta", lectureDetails(lecture)),
    );
    const has = ready[index];
    const chips = document.createElement("span");
    chips.className = "home-chips";
    if (has?.notes) chips.append(makeText("span", "home-chip notes-chip", "Notes"));
    if (has?.cards) chips.append(makeText("span", "home-chip notes-chip", countOf(has.cards, "card")));
    if (has?.slides) chips.append(makeText("span", "home-chip", "Slides"));
    if (chips.childElementCount) card.append(chips);
    card.addEventListener("click", () => openFromList(lecture.path));
    homeRecent.append(card);
  });
}

// the next exam with a date in any course, and how many times it was mentioned
// the closest exam with a date, across every course
async function findNextExam() {
  const courses = places.filter((place) => place.course);
  const found: { course: Place; group: ExamGroup; groups: ExamGroup[] }[] = [];
  await Promise.all(
    courses.map(async (course) => {
      try {
        const groups = await invoke<ExamGroup[]>("course_exam_notes", {
          folder: course.path,
          today: todayString(),
          minutesBehindUtc: new Date().getTimezoneOffset(),
        });
        for (const group of groups) if (!group.past && group.date) found.push({ course, group, groups });
      } catch {
        // a course it can't read just doesn't count
      }
    }),
  );
  found.sort((a, b) => (a.group.date ?? "").localeCompare(b.group.date ?? ""));
  return found[0] ?? null;
}

async function drawNextExam() {
  const drawing = homeDrawn;
  const next = await findNextExam();
  if (drawing !== homeDrawn || page !== "home") return;

  homeExam.replaceChildren(makeText("span", "home-exam-label", "Next exam"));
  if (!next) {
    homeExam.append(
      makeText("h2", "home-card-title", "No exam dates yet"),
      makeText("p", "home-card-meta", "Add them on a course page. Lecture then shows everything said about each exam."),
    );
    return;
  }
  const { course, group } = next;
  const lectures = new Set(group.notes.map((note) => note.path)).size;
  const name = document.createElement("div");
  name.className = "home-exam-name";
  name.append(makeText("span", "home-exam-title", group.name), makeText("span", "home-card-meta", course.name));
  homeExam.append(name);
  homeExam.append(
    makeText(
      "p",
      "home-card-meta",
      group.notes.length
        ? `Your professor mentioned it ${group.notes.length} ${group.notes.length === 1 ? "time" : "times"}, in ${lectures} ${lectures === 1 ? "lecture" : "lectures"}.`
        : "Nothing said about it yet.",
    ),
  );
  const actions = document.createElement("div");
  actions.className = "home-actions";
  actions.append(makeButton("Practice test", "home-button light", () => openTests("exam")));
  if (group.notes.length) {
    actions.append(
      makeButton(`What was said`, "home-button", async () => {
        await openCourse(course.path);
        showCourseTab(true);
      }),
    );
  }
  homeExam.append(actions);
}

document.querySelector("#home-all-cards")!.addEventListener("click", () => setPage("cards"));

// --- hiding the sidebar ---

function setSidebarHidden(hidden: boolean) {
  layout.classList.toggle("collapsed", hidden);
  expandButton.hidden = !hidden;
  try {
    localStorage.setItem("sidebarHidden", String(hidden));
  } catch {
    // not being able to remember this isn't a problem
  }
}

collapseButton.addEventListener("click", () => setSidebarHidden(true));
expandButton.addEventListener("click", () => setSidebarHidden(false));

// ⌘\ toggles it, same as a lot of Mac apps
document.addEventListener("keydown", (event) => {
  if (event.metaKey && event.key === "\\") {
    event.preventDefault();
    setSidebarHidden(!layout.classList.contains("collapsed"));
  }
});

try {
  if (localStorage.getItem("sidebarHidden") === "true") setSidebarHidden(true);
} catch {
  // start with it showing
}

// a quiet tick so you know the mark worked without looking at the screen
function playTick() {
  if (!audioContext) return;
  const tone = audioContext.createOscillator();
  const volume = audioContext.createGain();
  const now = audioContext.currentTime;

  tone.frequency.value = 880;
  volume.gain.setValueAtTime(0.08, now);
  volume.gain.exponentialRampToValueAtTime(0.001, now + 0.12);

  tone.connect(volume).connect(audioContext.destination);
  tone.start(now);
  tone.stop(now + 0.12);
}

// fires for both the Mark button and the ⌥⌘M hotkey
listen<number>("mark-added", (event) => {
  markCount++;
  addTimelineMark(event.payload);
  playTick();
  statusText.textContent = `Marked ${formatTime(event.payload)} (${markCount} ${markCount === 1 ? "mark" : "marks"})`;
});

// the transcriber works through the recording about a minute at a time during class
listen<number>("transcribed-up-to", (event) => {
  if (!recordButton.classList.contains("recording")) return;
  progressText.textContent = `Transcribed up to ${formatTime(event.payload)}`;
});

// the transcriber takes breaks when the mac gets warm. the recording keeps going either way
listen<boolean>("transcription-resting", (event) => {
  if (!recordButton.classList.contains("recording") || !event.payload) return;
  progressText.textContent = "Letting your Mac cool down. Still recording, the transcript will catch up";
});

// each line is a button, clicking it jumps the audio to when that was said
// lecture → the file its sound is in, when that's not the .wav (a class kept smaller)
const soundFiles = new Map<string, string>();

function showTranscript(audioPath: string, transcript: Transcript) {
  rememberSpot();
  currentPath = audioPath;
  resumeSpot = true;
  mathLines = null;
  spokenLine = -1;
  examNotesBox.hidden = true;
  shownExamNotes = [];
  drawLines(transcript);
  transcriptList.scrollTop = 0;
  following = true;
  // a different lecture starts at the top, following along
  updateBackToPlaying();
  lastHidden = -1;
  loadMath(audioPath);
  loadExamNotes(audioPath);
  loadLectureNotes(audioPath);
  loadSlides(audioPath);

  // a recording with nothing in it would otherwise just leave a blank screen
  if (segments.length === 0) {
    statusText.textContent =
      "Nothing was heard in this recording, so there's no transcript. If someone was talking, check your microphone in System Settings → Sound";
  }

  showLectureName(transcript.title);
  lectureWhen.textContent = formatDate(whenWasClass(audioPath));
  lectureLength.textContent = "";
  shownExamNotes = [];
  showLectureWhere();
  showLectureChips();
  player.src = convertFileSrc(soundFiles.get(audioPath) ?? audioPath);
  scrubber.value = "0";
  updateScrubFill();
  playback.hidden = segments.length === 0;
  highlightOpenLecture();
  showRetranscribeButton();
}

// --- each lecture picks up where you stopped listening ---
// kept by the recording's file name, so moving or renaming a lecture doesn't lose it

let resumeSpot = false;
let lastRemembered = 0;

function spotKey(path: string) {
  return `listened:${path.slice(path.lastIndexOf("/") + 1)}`;
}

function rememberSpot() {
  if (!currentPath || !player.duration) return;
  const seconds = player.currentTime;
  try {
    // the very start or the very end isn't worth coming back to
    if (seconds < 5 || seconds > player.duration - 5) {
      localStorage.removeItem(spotKey(currentPath));
    } else {
      localStorage.setItem(spotKey(currentPath), String(Math.floor(seconds)));
    }
  } catch {
    // nowhere to keep it, it'll just start from the top
  }
}

function savedSpot(path: string) {
  try {
    return Number(localStorage.getItem(spotKey(path))) || 0;
  } catch {
    return 0;
  }
}

player.addEventListener("loadedmetadata", () => {
  if (!resumeSpot) return;
  resumeSpot = false;
  const seconds = savedSpot(currentPath);
  if (seconds > 0 && seconds < player.duration - 5) player.currentTime = seconds;
});
player.addEventListener("pause", rememberSpot);
player.addEventListener("ended", rememberSpot);
player.addEventListener("timeupdate", () => {
  if (Date.now() - lastRemembered < 5000) return;
  lastRemembered = Date.now();
  rememberSpot();
});
window.addEventListener("pagehide", rememberSpot);

// the lines themselves. kept apart from showTranscript so changing one word back
// doesn't restart the audio
function drawLines(transcript: Transcript) {
  // a fix changed the words, so the math needs working out again
  const wordsChanged = mathLines !== null && shownTranscript !== undefined && transcript !== shownTranscript;
  shownTranscript = transcript;
  segments = transcript.lines;
  lineButtons = [];
  currentLine = -1;
  closeFixPopup();
  transcriptList.replaceChildren();

  segments.forEach((segment, index) => {
    const item = document.createElement("li");
    const line = document.createElement("button");
    const time = document.createElement("time");
    const text = document.createElement("span");

    line.type = "button";
    line.className = "line";
    time.textContent = formatTime(segment.start_ms);
    // just the words, so an exam tag in front of them isn't counted as part of the line
    const words = document.createElement("span");
    words.className = "line-text";
    const math = index === spokenLine ? undefined : mathLines?.[index];
    if (math !== undefined) {
      words.textContent = math;
    } else {
      words.append(...lineText(segment, index));
    }
    text.append(words);
    line.classList.toggle("spoken", index === spokenLine);
    line.append(time, text);
    line.addEventListener("click", () => playFrom(index));
    line.addEventListener("dblclick", fixWordAt);

    const hide = document.createElement("button");
    hide.type = "button";
    hide.className = "hide-line";
    hide.textContent = "•••";
    hide.setAttribute("aria-label", "More for this line");
    hide.addEventListener("click", (event) => {
      event.stopPropagation();
      openLineMenu(hide, index);
    });

    // a stretch of hidden lines shows up as one row you can open back up
    if (segment.hidden && !segments[index - 1]?.hidden) {
      transcriptList.append(hiddenRow(index));
    }
    item.hidden = Boolean(segment.hidden);
    item.className = "transcript-line";
    item.append(line, hide);
    transcriptList.append(item);
    lineButtons.push(line);
  });

  // rust works out which lines each mark covers (see marks.rs)
  markStarts = [];
  for (const range of transcript.marks) {
    const firstLine = segments[range.first_line];
    if (firstLine) markStarts.push(firstLine.start_ms);
    for (let index = range.first_line; index <= range.last_line; index++) {
      lineButtons[index]?.classList.add("in-mark");
    }
    lineButtons[range.first_line]?.classList.add("marked");
    lineButtons[range.first_line]?.setAttribute("title", `You marked this at ${formatTime(range.mark_ms)}`);
  }
  tagLines();
  drawScrubMarks();
  showLectureChips();

  // done fixing that line: it goes back to math once the new math is worked out
  if (wordsChanged) {
    spokenLine = -1;
    loadMath(currentPath);
  }
}

// --- math lectures: "6 times the sine squared of 0" shown as 6 × sin²(0) ---
// in a math course the transcript shows math. the spoken words are still underneath
// (search and word fixes use them), and double clicking a line shows them to fix a word

let mathLines: string[] | null = null;
let shownTranscript: Transcript | undefined;
// the line showing its spoken words right now, -1 for none
let spokenLine = -1;

function showingMath() {
  return mathLines !== null;
}

// rust only sends math lines for lectures in a math course
async function loadMath(path: string) {
  try {
    const lines = await invoke<string[] | null>("math_view", { path });
    if (currentPath !== path) return;
    mathLines = lines;
    if (lines && shownTranscript) redrawKeepingScroll(shownTranscript);
  } catch {
    // stays as spoken words
  }
}

function redrawKeepingScroll(transcript: Transcript) {
  const scrolled = transcriptList.scrollTop;
  drawLines(transcript);
  transcriptList.scrollTop = scrolled;
}

function showSpoken(index: number) {
  spokenLine = index;
  if (shownTranscript) redrawKeepingScroll(shownTranscript);
}

// --- about the exam: everything the professor said about it, found by rust (emphasis.rs) ---
// dates, review days, sample questions, what's on it and what isn't. a list you can open
// above the transcript, each one plays from where it was said

type ExamNote = {
  first_line: number;
  last_line: number;
  not_on_exam: boolean;
  on_exam: boolean;
  date: boolean;
  material: boolean;
  // just the part about the exam
  said: string;
  // the exams it's under, like "Test 4"
  exams: string[];
  start_ms: number;
  // you put it there yourself
  chosen: boolean;
};

const NEXT_EXAM = "Next exam";

// the menu on each exam note: which exam it's about. a wrong guess gets fixed once and stays fixed.
// on the course page it can also start a new exam, and the note goes under it once it's added
function moveMenu(
  path: string,
  atMs: number,
  current: string,
  chosen: boolean,
  // every exam it could go under: the ones you added and the ones the professor named ("Test 4")
  known: string[],
  done: () => void,
  newExam?: () => void,
) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "exam-move";
  button.setAttribute("aria-label", `Which exam this is about: ${current}`);
  button.setAttribute("aria-haspopup", "menu");
  const label = document.createElement("span");
  label.textContent = current;
  button.append(label);
  button.insertAdjacentHTML("beforeend", icons.chevron);

  const move = (exam: string | null, clear = false) => async () => {
    await invoke("choose_exam", { path, atMs, exam, added: false, clear });
    done();
  };
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    const names = [...new Set(known)];
    if (!names.includes(current)) names.push(current);
    if (!names.includes(NEXT_EXAM)) names.push(NEXT_EXAM);
    const items: MenuItem[] = names.map((name) => ({
      label: name === current ? `✓ ${name}` : name,
      run: name === current ? () => {} : move(name),
    }));
    items.push({ label: "Not about an exam", run: move(null) });
    if (chosen) items.push({ label: "Sort automatically", run: move(null, true) });
    if (newExam) items.push({ label: "New exam…", run: newExam });
    openMenu(button, items);
  });
  return button;
}

// the little labels on an exam note
function examTags(note: { not_on_exam: boolean; on_exam: boolean; date: boolean; material: boolean }, exams: string[] = []) {
  const names = [
    ...exams,
    ...(note.not_on_exam ? ["Not on the exam"] : []),
    ...(note.on_exam ? ["On the exam"] : []),
    ...(note.date ? ["Date"] : []),
    ...(note.material ? ["Study material"] : []),
  ];
  if (names.length === 0) return null;
  const tags = document.createElement("span");
  tags.className = "exam-note-tags";
  for (const name of names) {
    const tag = document.createElement("span");
    tag.className = "exam-note-tag";
    tag.textContent = name;
    tags.append(tag);
  }
  return tags;
}

const examNotesBox = document.querySelector<HTMLElement>("#exam-notes")!;
// what the open lecture said about the exam, for the tags on its lines and the flags on the bar
let shownExamNotes: ExamNote[] = [];
const examNotesToggle = document.querySelector<HTMLButtonElement>("#exam-notes-toggle")!;
const examNotesCount = document.querySelector<HTMLElement>("#exam-notes-count")!;
const examNotesList = document.querySelector<HTMLOListElement>("#exam-notes-list")!;

// the course the open lecture is in, so its exam notes can be moved between your exams
let lectureCourse: { folder: string; exams: CourseExam[] } | null = null;

async function loadExamNotes(path: string) {
  try {
    const folder = placeOfLecture(path)?.split("/")[0];
    const inCourse = folder !== undefined && places.some((place) => place.path === folder && place.course);
    const [notes, course] = await Promise.all([
      invoke<ExamNote[]>("exam_notes", { path, minutesBehindUtc: new Date().getTimezoneOffset() }),
      inCourse ? invoke<Course>("course_settings", { folder }) : Promise.resolve(null),
    ]);
    if (currentPath !== path) return;
    lectureCourse = course && folder ? { folder, exams: course.exams ?? [] } : null;
    showExamNotes(notes);
  } catch {
    examNotesBox.hidden = true;
  }
}

function showExamNotes(notes: ExamNote[]) {
  shownExamNotes = notes;
  tagLines();
  drawScrubMarks();
  showLectureChips();
  examNotesBox.hidden = notes.length === 0;
  examNotesCount.textContent = String(notes.length);
  examNotesList.replaceChildren(
    ...notes.map((note) => {
      const item = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      const time = document.createElement("time");
      time.textContent = formatTime(segments[note.first_line]?.start_ms ?? 0);
      const said = document.createElement("span");
      said.className = "exam-note-text";
      said.textContent = note.said;
      // in a course the menu already says which exam, outside one the name is a tag
      // ("Next exam" just means it isn't under one of yours, so no tag for that)
      const names = lectureCourse ? [] : note.exams.filter((name) => name !== NEXT_EXAM);
      const tags = examTags(note, names);
      button.append(time, ...(tags ? [tags] : []), said);
      button.addEventListener("click", () => {
        lineButtons[note.first_line]?.scrollIntoView({ block: "center", behavior: "smooth" });
        playFrom(note.first_line);
      });
      item.append(button);
      if (lectureCourse) {
        const path = currentPath;
        const known = [...lectureCourse.exams.map((exam) => exam.name), ...notes.flatMap((other) => other.exams)];
        item.append(moveMenu(path, note.start_ms, note.exams[0] ?? NEXT_EXAM, note.chosen, known, () => loadExamNotes(path)));
      }
      return item;
    }),
  );
  setExamNotesOpen(savedExamNotesOpen());
}

function savedExamNotesOpen() {
  try {
    return localStorage.getItem("examNotesOpen") === "true";
  } catch {
    return false;
  }
}

function setExamNotesOpen(open: boolean) {
  examNotesList.hidden = !open;
  examNotesToggle.setAttribute("aria-expanded", String(open));
  try {
    localStorage.setItem("examNotesOpen", String(open));
  } catch {
    // it just won't be remembered
  }
}

examNotesToggle.addEventListener("click", () => setExamNotesOpen(examNotesList.hidden === true));

// --- hiding lines: side conversations, someone's name ---

let lastHidden = -1;

function hiddenRow(first: number) {
  let last = first;
  while (segments[last + 1]?.hidden) last++;
  const count = last - first + 1;

  const item = document.createElement("li");
  item.className = "hidden-lines";
  const row = document.createElement("button");
  row.type = "button";
  const label = document.createElement("span");
  label.textContent = count === 1 ? "1 line hidden" : `${count} lines hidden`;
  const show = document.createElement("span");
  show.className = "hidden-show";
  show.textContent = "Show";
  row.append(label, show);
  row.addEventListener("click", () => setHidden(first, last, false));
  item.append(row);
  return item;
}

// the ••• on a line: hide it, or add it to the exam notes when Lecture missed it
function openLineMenu(anchor: HTMLElement, index: number) {
  closeFixPopup();
  fixPopupWord = anchor;
  fixPopupScroll = transcriptList.scrollTop;
  const buttons = document.createElement("div");
  buttons.className = "line-menu";
  const item = (label: string, action: () => void) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "text-button";
    button.textContent = label;
    button.addEventListener("click", action);
    buttons.append(button);
  };
  item("Hide", () => {
    closeFixPopup();
    hideFrom(index, false);
  });
  if (lastHidden >= 0 && Math.abs(lastHidden - index) > 1) {
    item("Hide back to the last line you hid", () => {
      closeFixPopup();
      hideFrom(index, true);
    });
  }
  if (segments[index]?.not_exam) {
    item("This is about the exam", () => {
      closeFixPopup();
      setNotExam(index, false);
    });
  } else if (shownExamNotes.some((note) => index >= note.first_line && index <= note.last_line)) {
    item("Not about the exam", () => {
      closeFixPopup();
      setNotExam(index, true);
    });
  } else if (lectureCourse) {
    item("Add to exam notes", () => chooseExamFor(anchor, index));
  }
  if (proNames && currentPath && canMake(currentPath)) {
    item("Make a flashcard from this", () => openCardPopup(anchor, index));
  }
  fixPopup.replaceChildren(buttons);
  fixPopup.hidden = false;
  placePopup(anchor.getBoundingClientRect());
  (buttons.firstElementChild as HTMLButtonElement).focus();
}

// which exam a line you're adding is about
function chooseExamFor(anchor: HTMLElement, index: number) {
  if (!lectureCourse) return;
  const label = document.createElement("p");
  label.className = "fix-heard";
  label.textContent = "Which exam is this about?";
  const buttons = document.createElement("div");
  buttons.className = "line-menu";
  const path = currentPath;
  const names = [...lectureCourse.exams.map((exam) => exam.name), NEXT_EXAM];
  for (const name of names) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "text-button";
    button.textContent = name;
    button.addEventListener("click", async () => {
      try {
        await invoke("choose_exam", { path, atMs: segments[index].start_ms, exam: name, added: true, clear: false });
        closeFixPopup();
        statusText.textContent = `Added to exam notes under ${name}`;
        loadExamNotes(path);
      } catch (error) {
        statusText.textContent = String(error);
      }
    });
    buttons.append(button);
  }
  fixPopup.replaceChildren(label, buttons);
  placePopup(anchor.getBoundingClientRect());
  (buttons.firstElementChild as HTMLButtonElement).focus();
}

function hideFrom(index: number, stretch: boolean) {
  // shift-click hides the whole stretch between this and the last line you hid
  const from = stretch && lastHidden >= 0 ? Math.min(lastHidden, index) : index;
  const to = stretch && lastHidden >= 0 ? Math.max(lastHidden, index) : index;
  lastHidden = index;
  setHidden(from, to, true);
}

async function setHidden(first: number, last: number, hidden: boolean) {
  const scrolled = transcriptList.scrollTop;
  try {
    drawLines(await invoke<Transcript>("hide_lines", { path: currentPath, first, last, hidden }));
    transcriptList.scrollTop = scrolled;
    refreshLectureList();
  } catch (error) {
    statusText.textContent = String(error);
  }
}

async function setNotExam(line: number, notExam: boolean) {
  const path = currentPath;
  const scrolled = transcriptList.scrollTop;
  try {
    const transcript = await invoke<Transcript>("set_not_exam", { path, line, notExam });
    // you opened another lecture meanwhile
    if (currentPath !== path) return;
    drawLines(transcript);
    transcriptList.scrollTop = scrolled;
    await loadExamNotes(path);
  } catch (error) {
    statusText.textContent = String(error);
  }
}

// playing straight through skips what you hid
function skipHidden() {
  const segment = segments[currentLine];
  if (!segment?.hidden || player.paused) return;
  const next = segments.findIndex((other, index) => index > currentLine && !other.hidden);
  if (next >= 0) {
    player.currentTime = segments[next].start_ms / 1000;
  } else {
    player.pause();
  }
}

// a line's words, with the ones a course fix changed underlined
// fixed words get the amber underline, unsure ones a gray dotted one
function lineText(segment: Segment, lineIndex: number) {
  const chars = Array.from(segment.text);
  const parts: (Node | string)[] = [];
  let at = 0;

  const marked = [
    ...(segment.fixes ?? []).map((fix, index) => ({ start: fix.start, end: fix.end, fix, index })),
    ...(showUnsure() ? (segment.unsure ?? []) : []).map((unsure, index) => ({ start: unsure.start, end: unsure.end, unsure, index })),
  ].sort((a, b) => a.start - b.start);

  for (const spot of marked) {
    if (spot.start < at || spot.end > chars.length) continue;
    parts.push(chars.slice(at, spot.start).join(""));
    const word = document.createElement("span");
    word.textContent = chars.slice(spot.start, spot.end).join("");
    if ("fix" in spot && spot.fix) {
      const heard = spot.fix.heard;
      word.className = "fixed-word";
      word.title = `Lecture heard "${heard}"`;
      word.addEventListener("click", (event) => {
        // just this word, not playing the line
        event.stopPropagation();
        openFixPopup(word, lineIndex, spot.index, heard);
      });
    } else if ("unsure" in spot && spot.unsure) {
      const unsure = spot.unsure;
      word.className = "unsure-word";
      word.addEventListener("click", (event) => {
        event.stopPropagation();
        openUnsurePopup(word, lineIndex, spot.index, unsure);
      });
    }
    parts.push(word);
    at = spot.end;
  }
  parts.push(chars.slice(at).join(""));
  return parts;
}

// --- unsure words: what the other model heard, one tap to use it ---
// off for now. tested on a real class (Nov 18) the two speech models make the same mistakes,
// so their second opinions were mostly wrong. the confidence is still saved with each transcript,
// so a better second opinion (the on-device language model) can turn this back on
const SHOW_UNSURE = false;
// and it's part of Pro when it's on
const showUnsure = () => SHOW_UNSURE && proOn();

function openUnsurePopup(word: HTMLElement, line: number, index: number, unsure: Unsure) {
  closeFixPopup();
  fixPopupWord = word;
  fixPopupScroll = transcriptList.scrollTop;
  word.classList.add("active");
  const heard = word.textContent ?? "";

  const label = document.createElement("p");
  label.className = "fix-heard";
  label.textContent = unsure.options?.length ? "Lecture isn't sure. The other model heard" : "Lecture isn't sure it heard this right";

  const buttons = document.createElement("div");
  buttons.className = "fix-buttons";
  for (const option of unsure.options ?? []) {
    const use = document.createElement("button");
    use.type = "button";
    use.className = "text-button option-button";
    use.textContent = option;
    use.addEventListener("click", () =>
      updateLines("change_one_word", { line, near: unsure.start, heard, word: option }),
    );
    buttons.append(use);
  }
  const right = document.createElement("button");
  right.type = "button";
  right.className = "text-button";
  right.textContent = "It's right";
  right.addEventListener("click", () => updateLines("sure_now", { line, word: index }));
  buttons.append(right);

  fixPopup.replaceChildren(label, buttons);
  fixPopup.hidden = false;
  placePopup(word.getBoundingClientRect());
  (buttons.firstElementChild as HTMLButtonElement).focus();
}

async function updateLines(command: string, args: Record<string, unknown>) {
  const scrolled = transcriptList.scrollTop;
  try {
    drawLines(await invoke<Transcript>(command, { path: currentPath, ...args }));
    transcriptList.scrollTop = scrolled;
  } catch (error) {
    statusText.textContent = String(error);
    closeFixPopup();
  }
}

// after a transcript is ready, the other model gives a second opinion on the unsure words.
// it fills in a moment later, the transcript is already usable
async function crossCheck(path: string) {
  progressText.textContent = "Double-checking unsure words";
  try {
    const transcript = await invoke<Transcript>("cross_check", { path });
    if (currentPath === path) {
      const scrolled = transcriptList.scrollTop;
      drawLines(transcript);
      transcriptList.scrollTop = scrolled;
    }
  } catch {
    // the gray underlines are still there, just without suggestions
  } finally {
    if (progressText.textContent === "Double-checking unsure words") progressText.textContent = "";
  }
}

// --- fixing a word from the transcript: double click it, type what it should say ---

type FixedWord = { transcript: Transcript; course: string | null; lectures: number };

const wordLetter = /[\p{L}\p{N}'’-]/u;

function fixWordAt(event: MouseEvent) {
  const line = event.currentTarget as HTMLElement;
  const lineIndex = lineButtons.indexOf(line as HTMLButtonElement);
  // a line with math in it first turns back into the words that were said, then you pick one.
  // a line without math already shows its words, so it goes straight to the fix
  const hasMath = mathLines !== null && mathLines[lineIndex] !== segments[lineIndex]?.text;
  if (hasMath && lineIndex !== spokenLine) {
    showSpoken(lineIndex);
    return;
  }
  const caret = document.caretRangeFromPoint(event.clientX, event.clientY);
  const node = caret?.startContainer;
  if (!caret || !node || node.nodeType !== Node.TEXT_NODE || !node.parentElement?.closest(".line-text")) return;

  // grow out from where you clicked to the whole word
  const text = node.textContent ?? "";
  let start = caret.startOffset;
  let end = caret.startOffset;
  while (start > 0 && wordLetter.test(text[start - 1])) start--;
  while (end < text.length && wordLetter.test(text[end])) end++;
  while (end > start && /['’-]/.test(text[end - 1])) end--;
  while (start < end && /['’-]/.test(text[start])) start++;
  if (start === end) return;

  const word = document.createRange();
  word.setStart(node, start);
  word.setEnd(node, end);
  // where the word starts in the line's text, so "just this one" changes this spot
  const before = document.createRange();
  before.setStart(line.querySelector(".line-text")!, 0);
  before.setEnd(node, start);
  const near = Array.from(before.toString()).length;
  openWordPopup(word.getBoundingClientRect(), text.slice(start, end), lineIndex, near);
}

// the course a lecture belongs to, if it's in one
function courseOfLecture(path: string) {
  const top = placeOfLecture(path)?.split("/")[0];
  return places.find((place) => place.path === top && place.course)?.name ?? null;
}

function openWordPopup(box: DOMRect, heard: string, lineIndex: number, near: number) {
  closeFixPopup();
  stopFollowing();
  fixPopupScroll = transcriptList.scrollTop;

  const form = document.createElement("form");
  form.className = "word-popup";

  const heardInput = document.createElement("input");
  heardInput.type = "text";
  heardInput.value = heard;
  heardInput.spellcheck = false;
  const heardLabel = document.createElement("label");
  heardLabel.append(Object.assign(document.createElement("span"), { textContent: "Lecture wrote" }), heardInput);

  const wordInput = document.createElement("input");
  wordInput.type = "text";
  wordInput.value = heard;
  wordInput.spellcheck = false;
  const wordLabel = document.createElement("label");
  wordLabel.append(Object.assign(document.createElement("span"), { textContent: "Should say" }), wordInput);

  const course = courseOfLecture(currentPath);
  const where = document.createElement("p");
  where.className = "fix-heard";
  where.textContent = course ? `All of them fixes every ${course} lecture` : "All of them fixes this whole lecture";

  const justThis = document.createElement("button");
  justThis.type = "button";
  justThis.className = "text-button";
  justThis.textContent = "Just this one";

  const fix = document.createElement("button");
  fix.type = "submit";
  fix.className = "download-button";
  fix.textContent = "All of them";

  const buttons = document.createElement("div");
  buttons.className = "fix-buttons";
  buttons.append(justThis, fix);
  form.append(heardLabel, wordLabel, where, buttons);

  justThis.addEventListener("click", async () => {
    justThis.disabled = true;
    try {
      const transcript = await invoke<Transcript>("change_one_word", {
        path: currentPath,
        line: lineIndex,
        near,
        heard: heardInput.value,
        word: wordInput.value,
      });
      const scrolled = transcriptList.scrollTop;
      drawLines(transcript);
      transcriptList.scrollTop = scrolled;
    } catch (error) {
      where.textContent = String(error);
      justThis.disabled = false;
    }
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    fix.disabled = true;
    try {
      const result = await invoke<FixedWord>("fix_word", {
        path: currentPath,
        heard: heardInput.value,
        word: wordInput.value,
      });
      const scrolled = transcriptList.scrollTop;
      drawLines(result.transcript);
      transcriptList.scrollTop = scrolled;
      statusText.textContent =
        result.course && result.lectures > 1 ? `Fixed in ${result.lectures} ${result.course} lectures` : "";
      refreshLectureList();
    } catch (error) {
      where.textContent = String(error);
      fix.disabled = false;
    }
  });

  fixPopup.replaceChildren(form);
  fixPopup.hidden = false;
  placePopup(box);
  wordInput.focus();
  wordInput.select();
}

// under the word, kept inside the window
function placePopup(box: DOMRect) {
  const width = fixPopup.offsetWidth;
  const height = fixPopup.offsetHeight;
  const left = Math.min(Math.max(8, box.left + box.width / 2 - width / 2), window.innerWidth - width - 8);
  // flip above the word when there's no room under it
  const top = box.bottom + 8 + height > window.innerHeight - 8 ? box.top - 8 - height : box.bottom + 8;
  fixPopup.style.left = `${left}px`;
  fixPopup.style.top = `${top}px`;
}

// --- the popup for a fixed word: change it back or keep it ---

const fixPopup = document.createElement("div");
fixPopup.className = "fix-popup";
fixPopup.hidden = true;
fixPopup.setAttribute("role", "dialog");
document.body.append(fixPopup);
let fixPopupWord: HTMLElement | undefined;
let fixPopupScroll = 0;

function openFixPopup(word: HTMLElement, line: number, fix: number, heard: string) {
  closeFixPopup();
  fixPopupWord = word;
  fixPopupScroll = transcriptList.scrollTop;
  word.classList.add("active");

  const label = document.createElement("p");
  label.className = "fix-heard";
  label.append("Heard ");
  const heardWord = document.createElement("strong");
  heardWord.textContent = heard;
  label.append(heardWord);

  const changeBack = document.createElement("button");
  changeBack.type = "button";
  changeBack.className = "text-button";
  changeBack.textContent = "Change back";
  changeBack.addEventListener("click", () => updateFix("change_back_fix", line, fix));

  const keep = document.createElement("button");
  keep.type = "button";
  keep.className = "text-button";
  keep.textContent = "Keep";
  keep.addEventListener("click", () => updateFix("keep_fix", line, fix));

  const buttons = document.createElement("div");
  buttons.className = "fix-buttons";
  buttons.append(changeBack, keep);

  // the same fix all over this lecture can be kept in one go
  const fixedWord = word.textContent ?? "";
  const sameFixes = lineButtons.reduce(
    (count, button) =>
      count +
      [...button.querySelectorAll(".fixed-word")].filter(
        (other) => other.textContent?.toLowerCase() === fixedWord.toLowerCase(),
      ).length,
    0,
  );
  if (sameFixes > 1) {
    const keepAll = document.createElement("button");
    keepAll.type = "button";
    keepAll.className = "text-button";
    keepAll.textContent = `Keep all ${sameFixes}`;
    keepAll.addEventListener("click", () => updateAll(fixedWord));
    buttons.append(keepAll);
  }
  fixPopup.replaceChildren(label, buttons);
  fixPopup.hidden = false;
  placePopup(word.getBoundingClientRect());
  changeBack.focus();
}

// --- Make card: a flashcard of your own from a line of the transcript (Pro) ---
// the answer starts as what was said, you write the question. it's linked to that moment

function openCardPopup(anchor: HTMLElement, index: number) {
  const segment = segments[index];
  if (!segment) return;
  const path = currentPath;
  closeFixPopup();
  stopFollowing();
  fixPopupWord = anchor;
  fixPopupScroll = transcriptList.scrollTop;

  const form = document.createElement("form");
  form.className = "word-popup card-popup";
  form.append(makeText("strong", "card-popup-title", "New flashcard"));

  const question = document.createElement("input");
  question.type = "text";
  question.placeholder = "What should the card ask?";
  question.maxLength = 600;
  const questionLabel = document.createElement("label");
  questionLabel.append(makeText("span", "", "Question"), question);

  const answer = document.createElement("textarea");
  answer.rows = 3;
  answer.maxLength = 600;
  // the words as they were said, not the math version, so nothing gets lost
  answer.value = segment.text.trim();
  const answerLabel = document.createElement("label");
  answerLabel.append(makeText("span", "", "Answer"), answer);

  const lecture = allLectures.find((other) => other.path === path);
  const where = makeText("p", "fix-heard", `Goes in ${lecture ? lectureName(lecture) : "this lecture"}, linked to ${formatTime(segment.start_ms)}`);

  const add = document.createElement("button");
  add.type = "submit";
  add.className = "download-button";
  add.textContent = "Add card";
  const buttons = document.createElement("div");
  buttons.className = "fix-buttons";
  buttons.append(makeButton("Cancel", "text-button", closeFixPopup), add);
  form.append(questionLabel, answerLabel, where, buttons);

  // ⌘Return adds it from either box
  form.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && event.metaKey) {
      event.preventDefault();
      form.requestSubmit();
    }
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!question.value.trim()) {
      where.textContent = "Write a question first";
      question.focus();
      return;
    }
    if (!answer.value.trim()) {
      where.textContent = "The answer can't be empty";
      answer.focus();
      return;
    }
    add.disabled = true;
    try {
      await invoke("plugin:lecture-pro|add_my_card", {
        path,
        front: question.value,
        back: answer.value,
        at: Math.floor(segment.start_ms / 1000),
      });
      closeFixPopup();
      showToast("Added to this lecture's flashcards");
      if (path === currentPath) loadFlashcards(path);
    } catch (error) {
      where.textContent = String(error);
      add.disabled = false;
    }
  });

  fixPopup.replaceChildren(form);
  fixPopup.hidden = false;
  placePopup(anchor.getBoundingClientRect());
  question.focus();
}

function closeFixPopup() {
  fixPopup.hidden = true;
  fixPopupWord?.classList.remove("active");
  fixPopupWord = undefined;
}

async function updateAll(word: string) {
  const scrolled = transcriptList.scrollTop;
  try {
    drawLines(await invoke<Transcript>("keep_all_fixes", { path: currentPath, word }));
    transcriptList.scrollTop = scrolled;
  } catch (error) {
    statusText.textContent = String(error);
    closeFixPopup();
  }
}

async function updateFix(command: "change_back_fix" | "keep_fix", line: number, fix: number) {
  const scrolled = transcriptList.scrollTop;
  try {
    const transcript = await invoke<Transcript>(command, { path: currentPath, line, fix });
    drawLines(transcript);
    transcriptList.scrollTop = scrolled;
  } catch (error) {
    statusText.textContent = String(error);
    closeFixPopup();
  }
}

document.addEventListener("click", (event) => {
  // composedPath still has the popup when the button clicked was just swapped out for new ones
  const inside = event.composedPath().includes(fixPopup);
  if (!fixPopup.hidden && !inside && event.target !== fixPopupWord) closeFixPopup();
});
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  // first the popup closes, then the spoken line goes back to math
  if (!fixPopup.hidden) {
    closeFixPopup();
  } else if (spokenLine >= 0) {
    showSpoken(-1);
  }
});
// a line showing its spoken words goes back to math when you click anywhere else
// (Escape works too, and so does finishing a fix)
document.addEventListener("click", (event) => {
  if (spokenLine < 0 || !fixPopup.hidden) return;
  const path = event.composedPath();
  if (lineButtons[spokenLine] && path.includes(lineButtons[spokenLine])) return;
  showSpoken(-1);
});

// double clicking a word opens the fix popup, so the Mac's own double-click
// word selection would just leave a highlight behind. dragging to select still works
transcriptList.addEventListener("mousedown", (event) => {
  if (event.detail > 1) event.preventDefault();
});

// it sits under the word, so it goes away once the words scroll out from under it
transcriptList.addEventListener("scroll", () => {
  if (Math.abs(transcriptList.scrollTop - fixPopupScroll) > 8) closeFixPopup();
});

function playFrom(index: number) {
  player.currentTime = segments[index].start_ms / 1000;
  player.play().catch(() => {});
  followAgain();
}

// --- following along: the transcript keeps the playing line in view until you scroll yourself ---

const backToPlaying = document.querySelector<HTMLButtonElement>("#back-to-playing")!;
let following = true;

function stopFollowing() {
  following = false;
  updateBackToPlaying();
}

// pressing play, skipping or clicking a line brings it back to where you are, once.
// it goes by where the audio is now, not the line that was lit before you clicked
function followAgain() {
  following = true;
  showPlayingLine();
  updateBackToPlaying();
}

// only over the transcript: Notes and the other pages have nothing to scroll back to
function updateBackToPlaying() {
  backToPlaying.hidden = following || player.paused || currentLine < 0 || transcriptList.hidden || page !== "lectures";
}

// only things you do count, the smooth scrolling the app does itself doesn't
transcriptList.addEventListener("wheel", stopFollowing, { passive: true });
transcriptList.addEventListener("touchmove", stopFollowing, { passive: true });
transcriptList.addEventListener("pointerdown", (event) => {
  // grabbing the scrollbar
  if (event.target === transcriptList) stopFollowing();
});
transcriptList.addEventListener("keydown", (event) => {
  if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"].includes(event.key)) stopFollowing();
});
backToPlaying.addEventListener("click", () => {
  followAgain();
  lineButtons[currentLine]?.scrollIntoView({ block: "center", behavior: "smooth" });
});
player.addEventListener("play", followAgain);
player.addEventListener("pause", updateBackToPlaying);
player.addEventListener("seeked", followAgain);

// highlight whichever line is playing right now, and keep it in view while following
function showPlayingLine() {
  const nowMs = player.currentTime * 1000;
  const playing = segments.findIndex((segment) => nowMs >= segment.start_ms && nowMs < segment.end_ms);
  if (playing !== currentLine) {
    lineButtons[currentLine]?.classList.remove("current");
    currentLine = playing;
    lineButtons[currentLine]?.classList.add("current");
  }
  if (following) lineButtons[currentLine]?.scrollIntoView({ block: "nearest", behavior: "smooth" });
}

player.addEventListener("timeupdate", () => {
  skipHidden();
  const before = currentLine;
  if (following) {
    // only scroll when the line changes, not on every tick
    const nowMs = player.currentTime * 1000;
    const segment = segments[currentLine];
    if (segment && nowMs >= segment.start_ms && nowMs < segment.end_ms) return updateBackToPlaying();
  }
  showPlayingLine();
  if (before !== currentLine) updateBackToPlaying();
});

// --- the play bar ---

function togglePlaying() {
  if (player.paused) {
    player.play().catch(() => {});
  } else {
    player.pause();
  }
}

function updatePlayButton() {
  playButton.classList.toggle("playing", !player.paused);
  playButton.setAttribute("aria-label", player.paused ? "Play" : "Pause");
}

function skipBy(seconds: number) {
  const end = player.duration || 0;
  player.currentTime = Math.min(end, Math.max(0, player.currentTime + seconds));
}

// the ember part of the track is drawn from --progress
function updateScrubFill() {
  const end = Number(scrubber.max);
  const percent = end > 0 ? (Number(scrubber.value) / end) * 100 : 0;
  scrubber.style.setProperty("--progress", `${percent}%`);
}

// little ember ticks on the track where each mark starts, click one to jump there
function drawScrubMarks() {
  scrubMarks.replaceChildren();
  const durationMs = player.duration * 1000;
  if (!durationMs) return;

  for (const startMs of markStarts) {
    const tick = document.createElement("button");
    tick.type = "button";
    tick.className = "scrub-mark";
    tick.innerHTML = svgIcon('<path d="M6 3h8v14l-4-3-4 3z" />');
    tick.style.left = `${(startMs / durationMs) * 100}%`;
    tick.setAttribute("aria-label", `Play your mark at ${formatTime(startMs)}`);
    tick.title = `Your mark, ${formatTime(startMs)}`;
    tick.addEventListener("click", () => {
      player.currentTime = startMs / 1000;
      player.play().catch(() => {});
    });
    scrubMarks.append(tick);
  }

  // amber flags where the professor talked about the exam
  for (const note of shownExamNotes) {
    const startMs = segments[note.first_line]?.start_ms ?? note.start_ms;
    const flag = document.createElement("button");
    flag.type = "button";
    flag.className = "scrub-exam";
    flag.style.left = `${Math.min(100, (startMs / durationMs) * 100)}%`;
    flag.setAttribute("aria-label", `Play what was said about the exam at ${formatTime(startMs)}`);
    flag.title = `About the exam, ${formatTime(startMs)}`;
    flag.innerHTML = svgIcon('<path d="M5 17V3.5M5 4h9l-2 3.5 2 3.5H5" />');
    flag.addEventListener("click", () => {
      if (segments[note.first_line]) playFrom(note.first_line);
    });
    scrubMarks.append(flag);
  }
}

playButton.addEventListener("click", togglePlaying);
backButton.addEventListener("click", () => skipBy(-15));
forwardButton.addEventListener("click", () => skipBy(15));
player.addEventListener("play", updatePlayButton);
player.addEventListener("pause", updatePlayButton);
player.addEventListener("ended", updatePlayButton);

player.addEventListener("loadedmetadata", () => {
  scrubber.max = String(player.duration);
  totalTimeText.textContent = formatTime(player.duration * 1000);
  updateScrubFill();
  drawScrubMarks();
});

player.addEventListener("timeupdate", () => {
  if (scrubbing) return;
  scrubber.value = String(player.currentTime);
  currentTimeText.textContent = formatTime(player.currentTime * 1000);
  updateScrubFill();
});

// while dragging just show the time, then jump when they let go
scrubber.addEventListener("input", () => {
  scrubbing = true;
  currentTimeText.textContent = formatTime(Number(scrubber.value) * 1000);
  updateScrubFill();
});

scrubber.addEventListener("change", () => {
  player.currentTime = Number(scrubber.value);
  scrubbing = false;
});

speedButton.addEventListener("click", () => {
  speedIndex = (speedIndex + 1) % playbackSpeeds.length;
  const speed = playbackSpeeds[speedIndex];
  player.playbackRate = speed;
  speedButton.textContent = `${speed}×`;
});

// on the Slides tab, left and right go through the slides (space still plays)
document.addEventListener("keydown", (event) => {
  if (page !== "lectures" || view !== "slides" || playback.hidden || !slidesFile || document.querySelector("dialog[open]")) return;
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  if (event.target instanceof Element && event.target.closest("input, textarea, select")) return;
  if (event.key === "ArrowRight") {
    event.preventDefault();
    goToSlide(slideNumber + 1);
  } else if (event.key === "ArrowLeft") {
    event.preventDefault();
    goToSlide(slideNumber - 1);
  }
});

// space plays and pauses, unless you're typing or on a button
document.addEventListener("keydown", (event) => {
  if (event.code !== "Space" || playback.hidden || page !== "lectures" || document.querySelector("dialog[open]")) return;
  const target = event.target as HTMLElement;
  if (target.closest("input, textarea, button")) return;
  event.preventDefault();
  togglePlaying();
});

async function openLecture(path: string, jumpToLine?: number) {
  try {
    const transcript = await invoke<Transcript>("open_lecture", { path });
    // a class kept smaller (Settings) plays from its .m4a. asking also tells the app it's
    // open, so it isn't made smaller while you listen
    const sound = await invoke<string>("sound_file", { path }).catch(() => path);
    soundFiles.set(path, sound);
    // opening a lecture from the sidebar closes the model screen (unless there's no model yet)
    if (!setup.hidden && modelStatus?.current) hideSetup();
    statusText.textContent = "";
    if (!coursePage.hidden) closeCourse();
    showTranscript(path, transcript);
    setSaveTo(placeOfLecture(path));
    rememberLastLecture(path);

    if (jumpToLine !== undefined) {
      // a search result goes to that line, not where you left off
      resumeSpot = false;
      // in a narrow window on Notes or Slides, the line would be on a tab you can't see
      if (!sideBySide && view !== "transcript") showView("transcript");
      lineButtons[jumpToLine]?.scrollIntoView({ block: "center" });
      playFrom(jumpToLine);
    }
  } catch (error) {
    statusText.textContent = String(error);
    // most likely it's not there anymore (deleted, or moved in Finder), so the list catches up
    await refreshLectureList().catch(() => {});
  }
}

// --- sidebar: saved lectures and search ---

function highlightOpenLecture() {
  for (const row of lectureList.querySelectorAll<HTMLElement>(".lecture-item, .lecture-row")) {
    row.classList.toggle("open", row.dataset.path === currentPath);
  }
}

// the list is being used: a name being typed, or a row's ⋯ menu (or class date box) open.
// redrawing would throw the name away, or leave the menu floating with nothing under it
function sidebarInUse() {
  return namingInSidebar() || (openMenuBox !== null && menuAnchor !== null && lectureList.contains(menuAnchor));
}
// a redraw put off until the menu closes (editInPlace redraws when the name is done anyway)
let redrawWhenMenuCloses = false;
// two redraws can overlap, like the one a menu closing lets go and the delete you picked in it.
// only the newest one draws, or a read from before the delete puts the lecture back (Dec 15)
let newestRedraw = 0;

async function refreshLectureList() {
  // an import or a finished transcript would otherwise redraw the list under you
  if (sidebarInUse()) {
    redrawWhenMenuCloses = true;
    return;
  }
  const redraw = ++newestRedraw;
  const [lectures, allPlaces] = await Promise.all([
    invoke<LectureSummary[]>("list_lectures"),
    invoke<Place[]>("list_places"),
  ]);
  if (redraw !== newestRedraw) return;
  places = allPlaces;
  allLectures = lectures;
  await loadNameSuggestions(lectures);
  if (redraw !== newestRedraw) return;
  updateRecordInto();
  if (page === "home") drawHomeSoon();
  // reading every lecture takes a moment, and a rename or a menu may have started meanwhile
  if (sidebarInUse()) {
    redrawWhenMenuCloses = true;
    return;
  }
  lectureList.replaceChildren();

  // courses and folders first, then whatever isn't in one (new recordings land there)
  for (const place of places.filter((place) => !place.path.includes("/"))) {
    lectureList.append(buildPlace(place, lectures));
  }
  for (const lecture of lectures.filter((lecture) => !lecture.folder)) {
    lectureList.append(editing ? buildEditableLecture(lecture) : buildLecture(lecture));
  }

  sidebarEmpty.textContent = "Your lectures will show up here after you record one.";
  sidebarEmpty.hidden = lectures.length > 0 || places.length > 0 || !searchResults.hidden;
  recordPolicy.hidden = lectures.length > 0 || recordButton.classList.contains("recording");
  highlightOpenLecture();
  // the open lecture may have moved, and a course page's count may have changed
  showLectureWhere();
  if (!coursePage.hidden) showCourseCount();
}

// --- suggested names (Lecture Pro) ---
// after a lecture is transcribed, Pro reads it and suggests a name. it shows under the lecture
// in the list and under its title, until you use it or dismiss it. you can also ask for one
// with Suggest a name. none of this shows in the free app: it only turns on when Pro answers

// undefined until we've asked once, then whether this is Lecture Pro
let proNames: boolean | undefined;

// is Pro on, and why (license.rs). proNames says the app has Pro in it, which is enough to open
// anything already made. making something new needs a pass, or one of the 3 free lectures. Pro
// checks this itself too, this is only so the window offers the right button
type Plan = "semester" | "year" | "forever";
type PassNotice = { kind: "soon" | "ended"; plan: Plan; ends: number; until: number };
type ProStatus = {
  on: boolean;
  why: "beta" | "forever" | "pass" | "grace" | "ended" | "free";
  plan: Plan | null;
  ends: number | null;
  until: number | null;
  free_left: number;
  free_lectures: string[];
  selling: boolean;
  notice: PassNotice | null;
};
let proStatus: ProStatus | null = null;

async function loadProStatus() {
  try {
    proStatus = await invoke<ProStatus | null>("plugin:lecture-pro|pro_status");
  } catch {
    // the free app has no Pro to ask
  }
}

function proOn() {
  return proStatus ? proStatus.on : proNames === true;
}

function canMake(path: string) {
  return proOn() || Boolean(proStatus?.free_lectures.includes(fileOf(path)));
}

const PLAN_NAMES: Record<Plan, string> = { semester: "Semester", year: "Year", forever: "Forever" };

function dayWords(secs: number) {
  return new Date(secs * 1000).toLocaleDateString(undefined, { month: "long", day: "numeric", year: "numeric" });
}

// a mic test shouldn't use up a free lecture (LONG_ENOUGH_MS in license.rs)
const FREE_LONG_ENOUGH_MS = 10 * 60 * 1000;

// where Write notes or Make flashcards would be, for a lecture Pro isn't on for
function proOffer(path: string) {
  const box = document.createElement("div");
  box.className = "pro-offer";
  const buttons = document.createElement("div");
  buttons.className = "pro-offer-buttons";
  const left = proStatus?.free_left ?? 0;
  const lecture = allLectures.find((other) => other.path === path);
  const longEnough = !lecture || lecture.duration_ms > FREE_LONG_ENOUGH_MS;
  let words: string;
  if (left > 0 && longEnough) {
    words = "Pro turns this class into notes, flashcards and a practice test. It takes a few minutes on your Mac.";
    buttons.append(makeButton(`Try Pro on this lecture (${left} free left)`, "study-button primary", () => tryPro(path)));
  } else if (left > 0) {
    words = `Notes, flashcards and practice tests come with Lecture Pro. You can try it free on ${countOf(left, "lecture")} longer than 10 minutes.`;
  } else if (proStatus?.why === "ended") {
    words = "Your Pro pass ended. Everything it made is still here, and new notes, flashcards and tests need another one.";
  } else {
    words = "You've used your free lectures, and what they made is yours to keep. Pro does this for every class.";
  }
  buttons.append(makeButton(left > 0 ? "See what Pro adds" : "See the plans", `study-button${left > 0 ? "" : " primary"}`, () => openPro()));
  box.append(makeText("p", "", words), buttons);
  return box;
}

const tryingPro = new Set<string>();

async function tryPro(path: string) {
  if (tryingPro.has(path)) return;
  tryingPro.add(path);
  try {
    // it can't make anything without the model, so that comes first
    const model = await invoke<LanguageModelStatus>("plugin:lecture-pro|language_model_status");
    if (!model.downloaded) {
      showSetup(false);
      await showLanguageModel(false);
      if (!model.downloading) drawLanguageModel("missing", "Pro needs this first. It's a one-time 3 GB download, then go back to your lecture and press Try Pro.");
      languageModel.scrollIntoView({ block: "center" });
      return;
    }
    const when = await invoke<string>("plugin:lecture-pro|try_pro", { path });
    await loadProStatus();
    // cancelled a moment ago and trying again: its progress counts again
    for (const key of [jobKey("name", path), jobKey("notes", path, noteStyle), jobKey("cards", path), jobKey("practice", path)]) cancelling.delete(key);
    // progress may have come in already, and that's the better news
    const soon = when === "now" ? 0 : when;
    const notesKey = writingKey(path, noteStyle);
    if (!notesWriting.has(notesKey)) notesWriting.set(notesKey, soon);
    if (!cardsMaking.has(path)) cardsMaking.set(path, soon);
    if (!practiceMaking.has(path)) practiceMaking.set(path, "soon");
    practiceTrouble.delete(path);
    redrawForPro();
  } catch (error) {
    showToast(String(error), 6000);
  } finally {
    tryingPro.delete(path);
  }
}

// a pass started or ended, or a free lecture was used: whatever is showing goes by the new answer
function redrawForPro() {
  if (currentPath) {
    drawNotes();
    drawCards();
    showTitleSuggestion();
  }
  reviewBannerCache = null;
  if (page === "cards" && !studying && !reviewing) drawDecks();
  if (page === "tests") showTestReadiness();
  if (page === "focus") showFocusWaiting();
  if (!setup.hidden) {
    showWhatsPro();
    showProCard();
  }
  if (proDialog.open) drawPlans();
}

async function proChanged() {
  await loadProStatus();
  await refreshModelStatus().catch(() => {});
  redrawForPro();
  if (!setup.hidden && !firstLaunchSetup && !downloading) pickModel(modelStatus?.current ?? pickedModel);
  getFastIfNeeded();
  tellAboutPass();
}
listen("pro-changed", proChanged);

// Pro ended and only Most accurate is on this Mac. it keeps working until the free model is
// here, so class is never without a transcript
let gettingFast = false;
async function getFastIfNeeded() {
  if (!modelStatus?.needs_fast || gettingFast || downloading || recordButton.classList.contains("recording")) return;
  gettingFast = true;
  try {
    await invoke("download_model", { choice: "fast" });
    await refreshModelStatus();
    if (!setup.hidden && !firstLaunchSetup) pickModel(modelStatus?.current ?? pickedModel);
  } catch (error) {
    // tried again next time Lecture opens
    console.warn("the free speech model didn't download", error);
  } finally {
    gettingFast = false;
  }
}

// one note about two weeks before a pass ends and one when it does, never during class or over
// something else that's open. it's marked as seen once it's closed
const passDialog = document.querySelector<HTMLDialogElement>("#pass-dialog")!;
let passShown: PassNotice | null = null;

function tellAboutPass() {
  const notice = proStatus?.notice;
  if (!notice || passDialog.open || document.querySelector("dialog[open]") || firstLaunchSetup) return;
  if (recordButton.classList.contains("recording") || document.hidden) return;
  const name = PLAN_NAMES[notice.plan];
  const over = Date.now() / 1000 >= notice.until;
  document.querySelector("#pass-title")!.textContent =
    notice.kind === "soon" ? `Your ${name} pass ends ${dayWords(notice.ends)}` : `Your ${name} pass ended`;
  document.querySelector("#pass-stays")!.textContent =
    "Everything you made stays. Your recordings, transcripts, notes, flashcards and tests all still open, and recording and transcribing are free.";
  const stops = "new notes, flashcards and tests, Review, asking Lecture to do things with ⌘K, and the most accurate speech model";
  document.querySelector("#pass-stops")!.textContent = over
    ? `What stopped: ${stops}. Nothing was charged, and nothing will be unless you get another pass.`
    : `Pro keeps working until ${dayWords(notice.until)}. After that these stop: ${stops}. It won't renew or charge you by itself.`;
  passShown = notice;
  passDialog.showModal();
}

passDialog.addEventListener("close", async () => {
  if (!passShown) return;
  const { kind, ends } = passShown;
  passShown = null;
  await invoke("plugin:lecture-pro|pro_notice_seen", { kind, ends }).catch(() => {});
  await loadProStatus();
});
document.querySelector("#pass-plans")!.addEventListener("click", () => {
  passDialog.close();
  openPro();
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) return;
  tellAboutPass();
  tellNews();
});

// while you type, Pro's model waits a moment. it shares the mac's graphics chip with this
// window, so letters showed up a second late while it was getting lectures ready (Dec 17).
// starting on focus means it's usually out of the way before the first key
let lastHold = 0;
function holdForTyping(event: Event) {
  if (!proNames) return;
  const target = event.target;
  if (!(target instanceof Element) || !target.closest("textarea, input, [contenteditable='true'], math-field")) return;
  // a checkbox or a slider isn't typing
  if (target instanceof HTMLInputElement && !["text", "search", "email", "url", "number"].includes(target.type)) return;
  const now = Date.now();
  if (now - lastHold < 500) return;
  lastHold = now;
  invoke("plugin:lecture-pro|hold_for_typing").catch(() => {});
}
document.addEventListener("keydown", holdForTyping, true);
document.addEventListener("focusin", holdForTyping, true);
// path → suggested name, only the ones worth showing
let nameSuggestions: Record<string, string> = {};
// path → what it's doing with that lecture: how far it's read, or why it's waiting
const namingNow = new Map<string, number | string>();
// lectures you asked for a name, so it can tell you if it couldn't
const askedForName = new Set<string>();

// --- Cancel for names, notes and flashcards (Lecture Pro) ---
// the window goes back right away. progress that was already on its way is ignored until
// Pro says it's stopped (an empty reason), so the button doesn't flip back to Cancel

type ProJob = "name" | "notes" | "cards" | "practice";
const cancelling = new Set<string>();
const jobKey = (job: ProJob, path: string, style?: NoteStyle) => `${job}|${path}|${style ?? ""}`;

async function cancelJob(job: ProJob, path: string, style?: NoteStyle) {
  const key = jobKey(job, path, style);
  cancelling.add(key);
  if (job === "name") {
    namingNow.delete(path);
    askedForName.delete(path);
    showNameState(path);
  } else if (job === "notes" && style) {
    notesWriting.delete(writingKey(path, style));
    if (path === currentPath) drawNotes();
  } else if (job === "cards") {
    cardsMaking.delete(path);
    if (path === currentPath) drawCards();
    if (page === "cards" && !studying) drawDecks();
  } else if (job === "practice") {
    practiceMaking.delete(path);
    redrawTestTab(path);
  }
  try {
    await invoke("plugin:lecture-pro|cancel_job", { path, job, style: style ?? null });
  } catch (error) {
    cancelling.delete(key);
    statusText.textContent = String(error);
  }
}

function cancelButton(onClick: () => void) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "export-button";
  button.textContent = "Cancel";
  button.addEventListener("click", onClick);
  return button;
}
// why it couldn't, shown for a few seconds where the suggestion would have been
const nameNotes = new Map<string, string>();

function noteAboutName(path: string, note: string) {
  nameNotes.set(path, note);
  showNameState(path);
  setTimeout(() => {
    if (nameNotes.get(path) !== note) return;
    nameNotes.delete(path);
    showNameState(path);
  }, 8000);
}

// what Pro says when you ask, and when it has to stop partway
const waitingFor: Record<string, string> = {
  "after-class": "Will suggest a name after class",
  "after-transcribing": "Will suggest a name when transcribing is done",
  "after-others": "Will suggest a name next",
  // a class or an import started partway through, and whisper goes first
  paused: "Paused while Lecture records or transcribes, picks up by itself after",
  // the helper takes a short break when the Mac warms up, then carries on by itself
  cooling: "Cooling down for a moment, your Mac is warm",
  // every answer is checked before the cards or questions are saved
  checking: "Checking every answer so nothing wrong gets studied",
};

// lectures too long for the model to read whole: their notes and flashcards only cover the
// first part, and say so
const tooLongLectures = new Set<string>();

async function checkTooLong(path: string) {
  try {
    const tooLong = await invoke<boolean>("plugin:lecture-pro|lecture_too_long", { path });
    if (tooLong === tooLongLectures.has(path)) return;
    if (tooLong) tooLongLectures.add(path);
    else tooLongLectures.delete(path);
    if (path !== currentPath) return;
    drawNotes();
    drawCards();
  } catch {
    // an older Pro without it: nothing to say
  }
}

function tooLongNote(what: string) {
  const note = document.createElement("p");
  note.className = "too-long-note";
  note.textContent = `This lecture is long, so the ${what} only cover the first part of it (about the first 75 minutes).`;
  return note;
}

const suggestNameButton = document.querySelector<HTMLButtonElement>("#suggest-name")!;
const titleSuggestion = document.querySelector<HTMLElement>("#title-suggestion")!;

async function loadNameSuggestions(lectures: LectureSummary[]) {
  if (proNames === false) return;
  // known before anything is drawn, so the right buttons show the first time
  if (proNames === undefined) {
    await loadProStatus();
    // once Lecture has drawn itself, not in the middle of it opening
    setTimeout(tellAboutPass, 1500);
  }
  try {
    nameSuggestions = await invoke<Record<string, string>>("plugin:lecture-pro|name_suggestions", {
      lectures: lectures.map((lecture) => ({ path: lecture.path, title: lecture.title })),
    });
    proNames = true;
  } catch (error) {
    // the free app doesn't have Pro to ask ("plugin lecture-pro not found"). anything else is
    // Pro having a bad moment, so the list goes without suggestions this time and asks again
    if (proNames === undefined && /not found/i.test(String(error))) proNames = false;
    nameSuggestions = {};
  }
  showTitleSuggestion();
}

// the number is how much of the lecture it's read. writing comes after that and takes a while
// too, so it says what it's doing then and doesn't sit at 100%
function readingThen(progress: number, writing: string) {
  return progress >= 1 ? writing : `Reading the lecture… ${Math.round(progress * 100)}%`;
}

function namingText(state: number | string) {
  if (typeof state === "string") return waitingFor[state] ?? "Will suggest a name soon";
  return state > 0 ? readingThen(state, "Suggesting a name…") : "Suggesting a name…";
}

// "Suggesting a name…", or the suggestion with buttons to use or dismiss it.
// none if there's nothing to show
function buildNameSuggestion(path: string) {
  const state = namingNow.get(path);
  const suggested = nameSuggestions[path];
  const note = nameNotes.get(path);
  if (state === undefined && suggested === undefined && note === undefined) return null;

  const line = document.createElement("div");
  line.className = "name-suggestion";
  line.dataset.path = path;

  if (state === undefined && suggested === undefined && note !== undefined) {
    line.classList.add("naming");
    line.textContent = note;
    return line;
  }

  if (state !== undefined) {
    line.classList.add("naming");
    const dot = document.createElement("span");
    dot.className = "naming-dot";
    dot.setAttribute("aria-hidden", "true");
    const words = document.createElement("span");
    words.textContent = namingText(state);
    line.append(dot, words);
    return line;
  }

  const label = document.createElement("span");
  label.className = "suggested-name";
  label.textContent = suggested;
  label.title = `Suggested name: ${suggested}`;

  const use = iconButton(icons.check, `Use the name ${suggested}`);
  use.classList.add("use-name");
  use.addEventListener("click", () => useSuggestedName(path, suggested));
  const dismiss = iconButton(icons.cross, "Dismiss this name");
  dismiss.addEventListener("click", async () => {
    await forgetNameSuggestion(path);
    showNameState(path);
  });

  line.append(label, use, dismiss);
  return line;
}

// redraws just what's about that one lecture (its line in the list, its ✦ button, and the
// title if it's open), so a rename you're typing or the scroll position isn't disturbed
function showNameState(path: string) {
  for (const row of lectureList.querySelectorAll<HTMLElement>(".lecture-item, .lecture-row")) {
    if (row.dataset.path !== path) continue;
    // in the normal list the line goes under the lecture's button, in edit mode under its name
    const holder = row.classList.contains("lecture-row") ? row.querySelector<HTMLElement>(".edit-text") : row.parentElement;
    if (!holder) continue;
    holder.querySelector(".name-suggestion")?.remove();
    const line = buildNameSuggestion(path);
    if (line) holder.append(line);
    const spark = row.querySelector<HTMLButtonElement>(".suggest-button");
    if (spark) showSparkState(spark, path);
  }
  if (path === currentPath) showTitleSuggestion();
}

function showSparkState(spark: HTMLButtonElement, path: string) {
  const working = namingNow.has(path);
  spark.disabled = working;
  spark.classList.toggle("working", working);
}

// under the open lecture's title, and the Suggest a name button next to Transcribe again
function showTitleSuggestion() {
  suggestNameButton.hidden = !proNames || !currentPath || !(canMake(currentPath) || namingNow.has(currentPath));
  titleSuggestion.replaceChildren();
  if (!proNames || !currentPath) return;
  const working = namingNow.has(currentPath);
  suggestNameButton.textContent = working ? "Cancel" : "Suggest a name";
  suggestNameButton.title = working ? "Stop suggesting a name" : "Read the transcript and suggest a name for this lecture";
  showLectureActions();
  const line = buildNameSuggestion(currentPath);
  if (line) titleSuggestion.append(line);
}

async function useSuggestedName(path: string, name: string) {
  try {
    await invoke("rename_lecture", { path, title: name });
    await forgetNameSuggestion(path);
    if (currentPath === path) showLectureName(name);
    await refreshLectureList();
  } catch (error) {
    statusText.textContent = String(error);
  }
}

async function forgetNameSuggestion(path: string) {
  delete nameSuggestions[path];
  if (!proNames) return;
  try {
    await invoke("plugin:lecture-pro|forget_name", { path });
  } catch {
    // it'd just show up again next time, nothing lost
  }
}

async function askForSuggestedName(path: string) {
  cancelling.delete(jobKey("name", path));
  nameNotes.delete(path);
  // shows it's working right away, before Pro even answers
  namingNow.set(path, 0);
  showNameState(path);
  try {
    const when = await invoke<string>("plugin:lecture-pro|suggest_name", { path });
    askedForName.add(path);
    // it may have already started (and sent progress) by the time this answer arrives
    if (when !== "now" && namingNow.get(path) === 0) namingNow.set(path, when);
  } catch (error) {
    namingNow.delete(path);
    noteAboutName(path, String(error));
  }
  showNameState(path);
}

suggestNameButton.addEventListener("click", () => {
  if (!currentPath) return;
  if (namingNow.has(currentPath)) cancelJob("name", currentPath);
  else askForSuggestedName(currentPath);
});

listen<[string, number]>("naming-progress", (event) => {
  if (!proNames) return;
  const [path, progress] = event.payload;
  if (cancelling.has(jobKey("name", path))) return;
  namingNow.set(path, progress);
  showNameState(path);
});

listen<[string, string]>("naming-waiting", (event) => {
  if (!proNames) return;
  const [path, why] = event.payload;
  if (cancelling.has(jobKey("name", path))) return;
  namingNow.set(path, why);
  showNameState(path);
});

listen<[string, string]>("name-suggested", (event) => {
  if (!proNames) return;
  const [path, name] = event.payload;
  cancelling.delete(jobKey("name", path));
  namingNow.delete(path);
  askedForName.delete(path);
  nameSuggestions[path] = name;
  showNameState(path);
});

listen<[string, string]>("naming-stopped", (event) => {
  if (!proNames) return;
  const [path, why] = event.payload;
  namingNow.delete(path);
  cancelling.delete(jobKey("name", path));
  // it only says why if you asked. lectures it skips on its own (you already named it,
  // nothing was said) don't need a message. no reason means you cancelled it
  if (askedForName.delete(path) && why) {
    noteAboutName(path, why);
  } else {
    showNameState(path);
  }
});

// the language model behind names, notes and flashcards, in Settings (not on the first
// launch, one download is plenty to start with)
const languageModel = document.querySelector<HTMLElement>("#language-model")!;
const languageModelNote = document.querySelector<HTMLElement>("#language-model-note")!;
const languageModelTrack = document.querySelector<HTMLElement>("#language-model-track")!;
const languageModelFill = document.querySelector<HTMLElement>("#language-model-fill")!;
const languageModelButton = document.querySelector<HTMLButtonElement>("#language-model-button")!;
const ABOUT_NAMES = "Writes notes, makes flashcards and suggests a name for each lecture after it's transcribed, right on your Mac.";
let languageModelState: "missing" | "downloading" | "ready" = "missing";
const removeModelDialog = document.querySelector<HTMLDialogElement>("#remove-model-dialog")!;

// asks first, since getting it back is another 3 GB download. Cancel is the default
function sureToRemove() {
  return new Promise<boolean>((resolve) => {
    const answer = (remove: boolean) => {
      removeModelDialog.removeEventListener("click", clicked);
      removeModelDialog.removeEventListener("cancel", cancelled);
      removeModelDialog.close();
      resolve(remove);
    };
    const clicked = (event: MouseEvent) => {
      const choice = (event.target as HTMLElement).closest<HTMLElement>("[data-choice]")?.dataset.choice;
      if (choice) answer(choice === "remove");
    };
    // Escape
    const cancelled = (event: Event) => {
      event.preventDefault();
      answer(false);
    };
    removeModelDialog.addEventListener("click", clicked);
    removeModelDialog.addEventListener("cancel", cancelled);
    removeModelDialog.showModal();
    removeModelDialog.querySelector<HTMLButtonElement>('[data-choice="cancel"]')!.focus();
  });
}

type LanguageModelStatus = { downloaded: boolean; downloading: boolean };

async function showLanguageModel(firstLaunch: boolean) {
  languageModel.hidden = true;
  if (!proNames || firstLaunch) return;
  try {
    const status = await invoke<LanguageModelStatus>("plugin:lecture-pro|language_model_status");
    drawLanguageModel(status.downloading ? "downloading" : status.downloaded ? "ready" : "missing");
    languageModel.hidden = false;
  } catch {
    // leave it hidden, nothing to offer
  }
}

function drawLanguageModel(state: typeof languageModelState, note?: string) {
  languageModelState = state;
  languageModelTrack.hidden = state !== "downloading";
  if (state !== "downloading") languageModelFill.style.width = "0%";
  if (state === "downloading") {
    languageModelButton.textContent = "Stop";
    languageModelNote.textContent = note ?? "Downloading…";
  } else if (state === "ready") {
    languageModelButton.textContent = "Remove";
    languageModelNote.textContent = note ?? `${ABOUT_NAMES} Downloaded (3 GB).`;
  } else {
    languageModelButton.textContent = "Download";
    languageModelNote.textContent = note ?? `${ABOUT_NAMES} A one-time 3 GB download.`;
  }
}

languageModelButton.addEventListener("click", async () => {
  if (languageModelState === "downloading") {
    await invoke("plugin:lecture-pro|stop_language_model_download").catch(() => {});
    return;
  }
  if (languageModelState === "ready") {
    if (!(await sureToRemove())) return;
    try {
      await invoke("plugin:lecture-pro|remove_language_model");
      drawLanguageModel("missing", `${ABOUT_NAMES} Removed. Download it again any time.`);
    } catch (error) {
      setupError.textContent = String(error);
    }
    return;
  }
  drawLanguageModel("downloading");
  setupError.textContent = "";
  try {
    await invoke("plugin:lecture-pro|download_language_model");
    drawLanguageModel("ready", `${ABOUT_NAMES} Downloaded. New lectures get all three after they're transcribed.`);
  } catch (error) {
    // right in the box, where you're already looking
    const stopped = String(error) === "Stopped";
    drawLanguageModel("missing", stopped ? `${ABOUT_NAMES} Stopped. Download it whenever you like.` : `Didn't download: ${error}`);
  }
});

listen<[number, number]>("language-model-progress", (event) => {
  if (languageModelState !== "downloading") return;
  const [done, total] = event.payload;
  if (total > 0) {
    languageModelFill.style.width = `${Math.min(100, (done / total) * 100).toFixed(1)}%`;
    languageModelNote.textContent = `Downloading… ${formatSize(done)} of ${formatSize(total)}`;
  } else {
    languageModelNote.textContent = `Downloading… ${formatSize(done)}`;
  }
});

// --- study notes (Lecture Pro) ---
// a Notes tab next to the transcript. Short or Step by step, written on the Mac after each
// lecture (in the style you picked last), the other style when you switch to it. math is
// LaTeX shown as real math, and every point ends with a time you can click to hear it

type NoteStyle = "short" | "step-by-step";
type LectureNotes = { short: string | null; step_by_step: string | null; style: NoteStyle };

const viewSwitch = document.querySelector<HTMLElement>("#view-switch")!;
const notesTab = viewSwitch.querySelector<HTMLButtonElement>('[data-view="notes"]')!;
const lectureNotes = document.querySelector<HTMLElement>("#lecture-notes")!;
const notesBody = document.querySelector<HTMLElement>("#notes-body")!;
const noteStyleButtons = [...document.querySelectorAll<HTMLButtonElement>(".note-styles [data-style]")];

type View = "transcript" | "notes" | "cards" | "slides";
let view: View = "transcript";
const cardsTab = viewSwitch.querySelector<HTMLButtonElement>('[data-view="cards"]')!;
const transcriptTab = viewSwitch.querySelector<HTMLButtonElement>('[data-view="transcript"]')!;
const cardsTabCount = document.querySelector<HTMLElement>("#cards-tab-count")!;
const railCards = document.querySelector<HTMLElement>("#rail-cards")!;
// with room, the transcript and the rail (Notes, Flashcards, Slides) sit side by side.
// in a narrow window it's one at a time, with Transcript as the first tab
const SIDE_BY_SIDE_WIDTH = 860;
let sideBySide = false;
let noteStyle: NoteStyle = "short";
let openNotes: LectureNotes | null = null;
// "path|style" → how far along, or why it's waiting
const notesWriting = new Map<string, number | string>();
// "path|style" → why it couldn't write them
const notesTrouble = new Map<string, string>();
// a jump goes this far before the time, since times are rounded to the half minute before
const JUMP_EARLY_SECS = 10;

const writingKey = (path: string, style: NoteStyle) => `${path}|${style}`;

async function loadLectureNotes(path: string) {
  openNotes = null;
  // Transcript and Slides are for everyone, Notes and Flashcards come with Pro
  viewSwitch.hidden = false;
  notesTab.hidden = !proNames;
  cardsTab.hidden = !proNames;
  if (!proNames) {
    cardsTabCount.textContent = "";
    if (view === "notes" || view === "cards") showView("transcript");
    else if (sideBySide) showView(view);
    return;
  }
  // Pro wasn't known yet when the rail picked a tab, so it may be on Slides instead of the one you use
  if (sideBySide && view !== railChoice()) showView(railChoice());
  loadFlashcards(path);
  checkTooLong(path);
  try {
    const notes = await invoke<LectureNotes>("plugin:lecture-pro|lecture_notes", { path });
    // you may have opened another lecture while this was loading
    if (path !== currentPath) return;
    openNotes = notes;
    noteStyle = notes.style;
  } catch {
    openNotes = { short: null, step_by_step: null, style: noteStyle };
  }
  drawNotes();
}

// what the rail can show: Notes and Flashcards are Pro, Slides is for everyone
function railViews(): View[] {
  return proNames ? ["notes", "cards", "slides"] : ["slides"];
}

// the rail tab you picked last, kept between launches
function railChoice(): View {
  let saved: string | null = null;
  try {
    saved = localStorage.getItem("railView");
  } catch {
    // nowhere to keep it, the first tab it is
  }
  const views = railViews();
  return views.includes(saved as View) ? (saved as View) : views[0];
}

function showView(next: View) {
  // side by side the transcript is always showing, so the tabs are only for the rail
  if (sideBySide && (next === "transcript" || !railViews().includes(next))) next = railChoice();
  // a Pro tab with no Pro (or not known yet) goes back to the transcript
  if (!sideBySide && next !== "transcript" && !railViews().includes(next)) next = "transcript";
  view = next;
  for (const tab of viewSwitch.querySelectorAll<HTMLButtonElement>("[data-view]")) {
    tab.setAttribute("aria-selected", String(tab.dataset.view === next));
  }
  transcriptTab.hidden = sideBySide;
  transcriptList.hidden = !sideBySide && next !== "transcript";
  lectureNotes.hidden = next !== "notes";
  railCards.hidden = next !== "cards";
  lectureSlides.hidden = next !== "slides";
  playback.classList.toggle("side-by-side", sideBySide);
  if (next !== "slides") closeFullSlide();
  if (next === "notes") drawNotes();
  if (next === "cards") drawRailCards();
  if (next === "slides") drawSlides();
  updateBackToPlaying();
}

viewSwitch.addEventListener("click", (event) => {
  const tab = (event.target as HTMLElement).closest<HTMLButtonElement>("[data-view]");
  if (!tab) return;
  const picked = tab.dataset.view as View;
  if (picked !== "transcript") {
    try {
      localStorage.setItem("railView", picked);
    } catch {
      // it just won't be remembered
    }
  }
  showView(picked);
});

// goes side by side (or back) as the window or the sidebar changes size. a hidden lecture
// measures 0 wide, which isn't a real size, so that's left alone
new ResizeObserver(() => {
  const width = playback.clientWidth;
  if (width === 0) return;
  const fits = width >= SIDE_BY_SIDE_WIDTH;
  if (fits === sideBySide) return;
  sideBySide = fits;
  // getting narrow goes back to the transcript, the rail is a tab away
  showView(fits ? railChoice() : "transcript");
  // the playing line may have moved while the columns changed
  if (following) lineButtons[currentLine]?.scrollIntoView({ block: "center" });
}).observe(playback);

for (const button of noteStyleButtons) {
  button.addEventListener("click", () => {
    noteStyle = button.dataset.style as NoteStyle;
    // nothing is written until you press Write notes: it takes a minute and warms the Mac
    drawNotes();
    // the style you pick is the one new lectures get too
    invoke("plugin:lecture-pro|set_note_style", { style: noteStyle }).catch(() => {});
  });
}

function notesFor(style: NoteStyle) {
  if (!openNotes) return null;
  return style === "short" ? openNotes.short : openNotes.step_by_step;
}

async function askForNotes(path: string, style: NoteStyle) {
  cancelling.delete(jobKey("notes", path, style));
  const key = writingKey(path, style);
  notesTrouble.delete(key);
  notesWriting.set(key, 0);
  drawNotes();
  try {
    const when = await invoke<string>("plugin:lecture-pro|write_notes", { path, style });
    if (when !== "now" && notesWriting.get(key) === 0) notesWriting.set(key, when);
  } catch (error) {
    notesWriting.delete(key);
    notesTrouble.set(key, String(error));
  }
  drawNotes();
}

function drawNotes() {
  for (const button of noteStyleButtons) {
    button.setAttribute("aria-checked", String(button.dataset.style === noteStyle));
  }
  if (view !== "notes" || !currentPath) return;
  notesBody.replaceChildren();
  const key = writingKey(currentPath, noteStyle);
  const notes = notesFor(noteStyle);
  const writing = notesWriting.get(key);
  const trouble = notesTrouble.get(key);

  if (notes) {
    if (tooLongLectures.has(currentPath)) notesBody.append(tooLongNote("notes"));
    notesBody.append(...buildNotes(notes));
    flagNotes(currentPath, noteStyle, notes);
    return;
  }

  const state = document.createElement("div");
  state.className = "notes-state";
  if (writing !== undefined) {
    const dot = document.createElement("span");
    dot.className = "naming-dot";
    dot.setAttribute("aria-hidden", "true");
    const words = document.createElement("span");
    words.textContent =
      typeof writing === "string"
        ? (waitingFor[writing] ?? "Will write notes soon").replace("suggest a name", "write notes")
        : writing > 0
          ? readingThen(writing, "Writing notes…")
          : "Writing notes…";
    const path = currentPath;
    const style = noteStyle;
    state.append(dot, words, cancelButton(() => cancelJob("notes", path, style)));
  } else if (!canMake(currentPath)) {
    state.className = "";
    state.append(proOffer(currentPath));
  } else {
    const words = document.createElement("p");
    const kind = noteStyle === "short" ? "short" : "step-by-step";
    words.textContent = trouble ?? `No ${kind} notes for this lecture yet. Writing them takes about a minute.`;
    const write = document.createElement("button");
    write.type = "button";
    write.className = "export-button";
    write.textContent = "Write notes";
    const path = currentPath;
    write.addEventListener("click", () => askForNotes(path, noteStyle));
    state.append(words, write);
  }
  notesBody.append(state);
}

// --- slides: the professor's PDF, kept with the lecture (<stem>.slides.pdf) ---
// drawn with pdf.js, which is only loaded the first time a lecture with slides is opened

const lectureSlides = document.querySelector<HTMLElement>("#lecture-slides")!;
const slidesEmpty = document.querySelector<HTMLElement>("#slides-empty")!;
const slidesView = document.querySelector<HTMLElement>("#slides-view")!;
const slideCanvas = document.querySelector<HTMLCanvasElement>("#slide-canvas")!;
const slideCount = document.querySelector<HTMLElement>("#slide-count")!;
const slidePrev = document.querySelector<HTMLButtonElement>("#slide-prev")!;
const slideNext = document.querySelector<HTMLButtonElement>("#slide-next")!;
const slidesInput = document.querySelector<HTMLInputElement>("#slides-input")!;

// the open lecture's PDF on disk, if it has one
let slidesFile: string | null = null;
// the task keeps the PDF open: destroying it frees the memory and the worker's copy
let slideDeck: { file: string; task: PDFDocumentLoadingTask; doc: PDFDocumentProxy } | null = null;
let slideNumber = 1;
let slideRender: RenderTask | null = null;
// bumped by Replace: the new PDF has the same name, so this keeps the webview from reusing the old one
let slidesVersion = 0;

function closeSlideDeck() {
  closeFullSlide();
  slideDeck?.task.destroy();
  slideDeck = null;
}

async function pdfjs() {
  const pdf = await import("pdfjs-dist");
  if (!pdf.GlobalWorkerOptions.workerSrc) {
    const worker = await import("pdfjs-dist/build/pdf.worker.min.mjs?url");
    pdf.GlobalWorkerOptions.workerSrc = worker.default;
  }
  return pdf;
}

async function loadSlides(path: string) {
  closeFullSlide();
  slidesFile = null;
  slideNumber = 1;
  try {
    slidesFile = await invoke<string | null>("lecture_slides", { path });
  } catch {
    slidesFile = null;
  }
  if (path !== currentPath) return;
  if (view === "slides") drawSlides();
}

async function drawSlides() {
  if (view !== "slides") return;
  const file = slidesFile;
  slidesEmpty.hidden = file !== null;
  slidesView.hidden = file === null;
  if (!file) {
    drawNearbySlides();
    return;
  }

  try {
    if (slideDeck?.file !== file) {
      const old = slideDeck;
      slideDeck = null;
      old?.task.destroy();
      const pdf = await pdfjs();
      const task = pdf.getDocument({ url: `${convertFileSrc(file)}?v=${slidesVersion}` });
      const doc = await task.promise;
      // another lecture (or Replace) may have come along while it loaded
      if (file !== slidesFile) {
        task.destroy();
        return;
      }
      slideDeck = { file, task, doc };
    }
    await drawSlide();
  } catch (error) {
    slidesView.hidden = true;
    slidesEmpty.hidden = false;
    statusText.textContent = `Couldn't open the slides: ${error}`;
  }
}

async function drawSlide() {
  if (!slideDeck || view !== "slides") return;
  const { doc } = slideDeck;
  slideNumber = Math.min(Math.max(1, slideNumber), doc.numPages);
  slideCount.textContent = `${slideNumber} of ${doc.numPages}`;
  slidePrev.disabled = slideNumber === 1;
  slideNext.disabled = slideNumber === doc.numPages;
  slideCanvas.setAttribute("aria-label", `Slide ${slideNumber}`);

  if (!slideFull.hidden) drawFullSlide();
  const page = await doc.getPage(slideNumber);
  // as big as fits in the tab with the buttons still showing, sharp on a retina screen
  const size = page.getViewport({ scale: 1 });
  const width = slidesView.clientWidth || 640;
  // so the size watcher below doesn't draw it a second time
  slideWidthDrawn = slidesView.clientWidth;
  const controls = slidesView.querySelector<HTMLElement>(".slide-controls")!.offsetHeight + 14;
  const room = lectureSlides.clientHeight - 32 - controls;
  // never smaller than readable: in a short window the tab scrolls instead
  const fit = Math.min(width / size.width, Math.max(room, 180) / size.height);
  const ratio = window.devicePixelRatio || 1;
  const viewport = page.getViewport({ scale: fit * ratio });
  slideRender?.cancel();
  slideCanvas.width = Math.floor(viewport.width);
  slideCanvas.height = Math.floor(viewport.height);
  slideCanvas.style.width = `${Math.floor(size.width * fit)}px`;
  slideCanvas.style.height = `${Math.floor(size.height * fit)}px`;
  const render = page.render({ canvas: slideCanvas, viewport });
  slideRender = render;
  try {
    await render.promise;
  } catch {
    // cancelled by a newer slide, which draws itself
  }
  if (slideRender === render) slideRender = null;
}

// --- a slide clicked big: over the whole window, as large as it fits, and zoomable ---

const slideFull = document.querySelector<HTMLElement>("#slide-full")!;
const slideFullScroll = document.querySelector<HTMLElement>("#slide-full-scroll")!;
const slideFullCanvas = document.querySelector<HTMLCanvasElement>("#slide-full-canvas")!;
const slideFullCount = document.querySelector<HTMLElement>("#slide-full-count")!;
const zoomOut = document.querySelector<HTMLButtonElement>("#slide-zoom-out")!;
const zoomIn = document.querySelector<HTMLButtonElement>("#slide-zoom-in")!;
const zoomLevel = document.querySelector<HTMLButtonElement>("#slide-zoom-level")!;
let fullRender: RenderTask | null = null;
// it lives on the page itself, so nothing in the sidebar or the top bar can sit over it
document.body.append(slideFull);

// 1 is the whole slide fitting the window, 5 is as close as it goes
let fullZoom = 1;
const MOST_ZOOM = 5;
const ZOOM_STEPS = [1, 1.5, 2, 3, 4, 5];
// the slide's size at zoom 1, in screen pixels per pdf point
let fullFit = 1;
let fullPageSize = { width: 0, height: 0 };
// webkit won't draw a canvas past ~16 million pixels, so very close zooms draw a bit softer
const MOST_CANVAS_PIXELS = 16_000_000;

function fitFullSlide() {
  const box = slideFullScroll.getBoundingClientRect();
  fullFit = Math.min((box.width - 48) / fullPageSize.width, (box.height - 24) / fullPageSize.height);
}

// sizes the slide on screen right away (a little blurry until it's drawn again)
function sizeFullSlide() {
  const scale = fullFit * fullZoom;
  slideFullCanvas.style.width = `${Math.floor(fullPageSize.width * scale)}px`;
  slideFullCanvas.style.height = `${Math.floor(fullPageSize.height * scale)}px`;
  slideFull.classList.toggle("zoomed", fullZoom > 1);
  zoomLevel.textContent = `${Math.round(fullZoom * 100)}%`;
  zoomOut.disabled = fullZoom <= 1;
  zoomIn.disabled = fullZoom >= MOST_ZOOM;
}

async function drawFullSlide() {
  if (!slideDeck || slideFull.hidden) return;
  const { doc } = slideDeck;
  const number = slideNumber;
  slideFullCount.textContent = `${number} of ${doc.numPages}`;
  (slideFull.querySelector("#slide-full-prev") as HTMLButtonElement).disabled = number === 1;
  (slideFull.querySelector("#slide-full-next") as HTMLButtonElement).disabled = number === doc.numPages;
  slideFullCanvas.setAttribute("aria-label", `Slide ${number}`);

  const page = await doc.getPage(number);
  if (number !== slideNumber || slideFull.hidden) return;
  fullPageSize = page.getViewport({ scale: 1 });
  fitFullSlide();
  sizeFullSlide();

  const scale = fullFit * fullZoom;
  const cssPixels = fullPageSize.width * fullPageSize.height * scale * scale;
  const ratio = Math.min(window.devicePixelRatio || 1, Math.sqrt(MOST_CANVAS_PIXELS / cssPixels));
  const viewport = page.getViewport({ scale: scale * ratio });
  fullRender?.cancel();
  // drawn off screen first, then swapped in, so zooming never flashes blank
  const drawing = document.createElement("canvas");
  drawing.width = Math.floor(viewport.width);
  drawing.height = Math.floor(viewport.height);
  const render = page.render({ canvas: drawing, viewport });
  fullRender = render;
  try {
    await render.promise;
  } catch {
    // a newer slide or zoom took over
    return;
  }
  if (fullRender !== render) return;
  fullRender = null;
  slideFullCanvas.width = drawing.width;
  slideFullCanvas.height = drawing.height;
  slideFullCanvas.getContext("2d")!.drawImage(drawing, 0, 0);
}

// zooms toward a point on screen (where the fingers are, or the middle for the buttons)
let sharpenLater = 0;
function setZoom(next: number, at?: { x: number; y: number }) {
  next = Math.min(Math.max(1, next), MOST_ZOOM);
  if (Math.abs(next - fullZoom) < 0.001 || !fullPageSize.width) return;
  const box = slideFullScroll.getBoundingClientRect();
  const point = at ?? { x: box.left + box.width / 2, y: box.top + box.height / 2 };
  const before = slideFullCanvas.getBoundingClientRect();
  const across = (point.x - before.left) / before.width;
  const down = (point.y - before.top) / before.height;

  fullZoom = next;
  sizeFullSlide();
  // keep the same spot of the slide under the fingers
  const after = slideFullCanvas.getBoundingClientRect();
  slideFullScroll.scrollLeft += after.left + across * after.width - point.x;
  slideFullScroll.scrollTop += after.top + down * after.height - point.y;

  clearTimeout(sharpenLater);
  sharpenLater = window.setTimeout(() => drawFullSlide(), 160);
}

function stepZoom(direction: 1 | -1) {
  const steps = direction > 0 ? ZOOM_STEPS : [...ZOOM_STEPS].reverse();
  const next = steps.find((step) => (direction > 0 ? step > fullZoom + 0.01 : step < fullZoom - 0.01));
  setZoom(next ?? (direction > 0 ? MOST_ZOOM : 1));
}

function openFullSlide() {
  if (!slideDeck) return;
  fullZoom = 1;
  slideFull.hidden = false;
  drawFullSlide();
  // focus goes to the view itself (no ring on Done), so keys reach it
  slideFull.focus();
}

function closeFullSlide() {
  if (slideFull.hidden) return;
  slideFull.hidden = true;
  fullRender?.cancel();
  clearTimeout(sharpenLater);
  document.querySelector<HTMLButtonElement>("#slide-stage")!.focus();
}

document.querySelector("#slide-stage")!.addEventListener("click", openFullSlide);
document.querySelector("#slide-full-close")!.addEventListener("click", closeFullSlide);
document.querySelector("#slide-full-prev")!.addEventListener("click", () => goToSlide(slideNumber - 1));
document.querySelector("#slide-full-next")!.addEventListener("click", () => goToSlide(slideNumber + 1));
zoomIn.addEventListener("click", () => stepZoom(1));
zoomOut.addEventListener("click", () => stepZoom(-1));
zoomLevel.addEventListener("click", () => setZoom(1));

// pinching on the trackpad: chrome-style webviews send it as a wheel with ctrl held,
// safari's webkit sends gesture events with a scale
slideFullScroll.addEventListener(
  "wheel",
  (event) => {
    if (!event.ctrlKey) return;
    event.preventDefault();
    setZoom(fullZoom * Math.exp(-event.deltaY * 0.01), { x: event.clientX, y: event.clientY });
  },
  { passive: false },
);

type PinchEvent = Event & { scale: number; clientX: number; clientY: number };
let pinchStart = 1;
slideFull.addEventListener("gesturestart", (event) => {
  event.preventDefault();
  pinchStart = fullZoom;
});
slideFull.addEventListener("gesturechange", (event) => {
  event.preventDefault();
  const pinch = event as PinchEvent;
  setZoom(pinchStart * pinch.scale, { x: pinch.clientX, y: pinch.clientY });
});
slideFull.addEventListener("gestureend", (event) => event.preventDefault());

// zoomed in, the slide can be dragged around with the mouse (two fingers scroll it too)
let panning: { x: number; y: number; left: number; top: number; moved: boolean } | null = null;
let justPanned = false;
slideFullCanvas.addEventListener("pointerdown", (event) => {
  if (fullZoom <= 1 || event.button !== 0) return;
  panning = { x: event.clientX, y: event.clientY, left: slideFullScroll.scrollLeft, top: slideFullScroll.scrollTop, moved: false };
  slideFullCanvas.setPointerCapture(event.pointerId);
  slideFull.classList.add("panning");
});
slideFullCanvas.addEventListener("pointermove", (event) => {
  if (!panning) return;
  const dx = event.clientX - panning.x;
  const dy = event.clientY - panning.y;
  if (Math.abs(dx) + Math.abs(dy) > 4) panning.moved = true;
  slideFullScroll.scrollLeft = panning.left - dx;
  slideFullScroll.scrollTop = panning.top - dy;
});
const stopPanning = () => {
  justPanned = panning?.moved ?? false;
  panning = null;
  slideFull.classList.remove("panning");
};
slideFullCanvas.addEventListener("pointerup", stopPanning);
slideFullCanvas.addEventListener("pointercancel", stopPanning);

// clicking the dark around the slide closes it. so does clicking the slide, unless it's zoomed in
slideFull.addEventListener("click", (event) => {
  const target = event.target as HTMLElement;
  if (target.closest(".slide-full-bar")) return;
  if (justPanned) {
    justPanned = false;
    return;
  }
  if (target === slideFullCanvas && fullZoom > 1) return;
  closeFullSlide();
});

document.addEventListener("keydown", (event) => {
  if (slideFull.hidden) return;
  // Tab stays on the big view's own buttons, nothing behind it
  if (event.key === "Tab") {
    const buttons = [...slideFull.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.shiftKey ? (at <= 0 ? buttons.length - 1 : at - 1) : (at + 1) % buttons.length;
    event.preventDefault();
    buttons[next]?.focus();
    return;
  }
  // cmd + and cmd - zoom, cmd 0 fits it again
  if (event.metaKey && (event.key === "=" || event.key === "+")) {
    event.preventDefault();
    stepZoom(1);
  } else if (event.metaKey && event.key === "-") {
    event.preventDefault();
    stepZoom(-1);
  } else if (event.metaKey && event.key === "0") {
    event.preventDefault();
    setZoom(1);
  } else if (event.key === "Escape") {
    event.preventDefault();
    closeFullSlide();
  } else if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
    // the Slides tab's own handler does the flipping, this just keeps it from doing anything else
    if (view !== "slides") goToSlide(slideNumber + (event.key === "ArrowRight" ? 1 : -1));
  }
});

function goToSlide(number: number) {
  if (!slideDeck) return;
  const next = Math.min(Math.max(1, number), slideDeck.doc.numPages);
  if (next === slideNumber) return;
  slideNumber = next;
  // a new slide starts out fitting the window again
  fullZoom = 1;
  slideFullScroll.scrollTo(0, 0);
  drawSlide();
}

slidePrev.addEventListener("click", () => goToSlide(slideNumber - 1));
slideNext.addEventListener("click", () => goToSlide(slideNumber + 1));

// a resized window redraws the slide at the new width
let slideResize = 0;
window.addEventListener("resize", () => {
  clearTimeout(slideResize);
  slideResize = window.setTimeout(() => {
    drawSlide();
    drawFullSlide();
  }, 150);
});

// the rail changes width without the window changing (the sidebar, going side by side), so the
// slide watches its own width. only a real change redraws it, a redraw blanks it for a moment
let slideWidthDrawn = 0;
new ResizeObserver(() => {
  const width = slidesView.clientWidth;
  if (width === 0 || Math.abs(width - slideWidthDrawn) < 2) return;
  slideWidthDrawn = width;
  clearTimeout(slideResize);
  slideResize = window.setTimeout(drawSlide, 150);
}).observe(slidesView);

// Add slides and Replace pick a PDF with the Mac's open panel
document.querySelector("#slides-add")!.addEventListener("click", () => slidesInput.click());
document.querySelector("#slides-replace")!.addEventListener("click", () => slidesInput.click());

slidesInput.addEventListener("change", async () => {
  const pdf = slidesInput.files?.[0];
  slidesInput.value = "";
  const path = currentPath;
  if (!pdf || !path) return;
  try {
    const bytes = new Uint8Array(await pdf.arrayBuffer());
    await invoke("attach_slides_data", bytes, { headers: { lecture: encodeURIComponent(path) } });
    slidesAdded(path, pdf.name);
  } catch (error) {
    statusText.textContent = String(error);
  }
});

document.querySelector("#slides-remove")!.addEventListener("click", async () => {
  const path = currentPath;
  if (!path) return;
  try {
    await invoke("remove_slides", { path });
    statusText.textContent = "Slides moved to the Trash";
    closeSlideDeck();
    await loadSlides(path);
  } catch (error) {
    statusText.textContent = String(error);
  }
});

async function slidesAdded(path: string, name: string) {
  statusText.textContent = `Added ${name}`;
  slidesVersion++;
  closeSlideDeck();
  if (path !== currentPath) return;
  await loadSlides(path);
  showView("slides");
}

// with no slides yet: the ones on other lectures nearby, one click to use them here too
const slidesNearby = document.querySelector<HTMLElement>("#slides-nearby")!;
type SharedSlides = { path: string; title: string | null; recorded_at: number };
type NearbySlides = SharedSlides & { slides: string; also: SharedSlides[] };

// what a choice is called. lectures from one folder go by the folder ("7.4, all 5 lectures" or
// "3 lectures in 7.4"), the full names are on hover. a long list from all over gets cut short
function nearbyName(lectures: SharedSlides[]) {
  const names = lectures.map((lecture) => lecture.title ?? formatDate(lecture.recorded_at));
  if (lectures.length < 2) return names[0] ?? "";
  const folder = placeOfLecture(lectures[0].path);
  if (folder && lectures.every((lecture) => placeOfLecture(lecture.path) === folder)) {
    const folderName = folder.split("/").pop();
    const inFolder = allLectures.filter((lecture) => lecture.folder === folder).length;
    return lectures.length === inFolder ? `${folderName}, all ${lectures.length} lectures` : `${lectures.length} lectures in ${folderName}`;
  }
  if (names.length > 3) return `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`;
  return joinNames(names);
}

async function drawNearbySlides() {
  const path = currentPath;
  slidesNearby.replaceChildren();
  slidesNearby.hidden = true;
  if (!path) return;
  let nearby: NearbySlides[] = [];
  try {
    nearby = await invoke<NearbySlides[]>("slides_nearby", { path });
  } catch {
    return;
  }
  if (path !== currentPath || slidesFile !== null || nearby.length === 0) return;
  const label = document.createElement("p");
  label.className = "slides-nearby-label";
  label.textContent = nearby.length === 1 ? "Or use the same slides as:" : "Or use the same slides as one of these:";
  slidesNearby.append(label);
  for (const other of nearby) {
    const use = document.createElement("button");
    use.type = "button";
    use.className = "text-button slides-nearby-button";
    // lectures that already share these slides are one choice, named together
    const names = [other, ...other.also].map((lecture) => lecture.title ?? formatDate(lecture.recorded_at));
    const name = names[0];
    use.textContent = nearbyName([other, ...other.also]);
    use.title = `Use the slides from ${joinNames(names)}`;
    use.addEventListener("click", async () => {
      try {
        await invoke("attach_slides", { path, source: other.slides });
        slidesAdded(path, `the slides from ${name}`);
      } catch (error) {
        statusText.textContent = String(error);
      }
    });
    slidesNearby.append(use);
  }
  slidesNearby.hidden = false;
}

// "A", "A and B", "A, B and C"
function joinNames(names: string[]) {
  if (names.length < 2) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

// a PDF dropped on the window goes to the open lecture
async function attachDroppedSlides(source: string) {
  const path = currentPath;
  if (!path) return;
  try {
    await invoke("attach_slides", { path, source });
    slidesAdded(path, source.split("/").pop() ?? "the slides");
  } catch (error) {
    statusText.textContent = String(error);
  }
}

// --- the ⚠: numbers in the notes or on a card that weren't said in class ---
// the model sometimes works the math out itself and gets it wrong, so Pro checks every point
// against what was said around its time

type CheckedPoint = { text: string; at: number | null };

function timeIn(text: string) {
  // the notes write times as (18:38)
  const time = text.match(/[([](\d{1,3}):(\d{2})[)\]]/);
  return time ? Number(time[1]) * 60 + Number(time[2]) : null;
}

async function notSaid(path: string, points: CheckedPoint[]) {
  try {
    return await invoke<string[][]>("plugin:lecture-pro|check_numbers", { path, points });
  } catch {
    // no check is better than a false alarm
    return points.map(() => []);
  }
}

function numberWarning(missing: string[]) {
  const warning = document.createElement("span");
  warning.className = "number-check";
  const which = missing.length === 1 ? missing[0] : `${missing.slice(0, -1).join(", ")} and ${missing[missing.length - 1]}`;
  warning.textContent = `⚠ Didn't hear ${which} around this part of class. Click the time to check it`;
  return warning;
}

async function flagNotes(path: string, style: NoteStyle, notes: string) {
  const points = notes
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("- "))
    .map((line) => ({ text: line.slice(2), at: timeIn(line) }));
  if (points.length === 0) return;
  const missing = await notSaid(path, points);
  // you may have switched lecture or style while it checked
  if (path !== currentPath || style !== noteStyle || view !== "notes") return;
  const items = notesBody.querySelectorAll<HTMLElement>(".notes-points li");
  missing.forEach((numbers, index) => {
    if (numbers.length === 0) return;
    const warning = numberWarning(numbers);
    // Fix this needs the time, it reads the part of class around it
    const { text, at } = points[index];
    if (at !== null) warning.append(" ", fixSlot(path, style, text, at));
    items[index]?.append(warning);
  });
}

// --- Fix this on a ⚠ (Pro): that one point, written again from the part of class around its
// time. Pro keeps the new version only if every number in it was said there ---

type FixState = { id: number | null; words: string };
// "path|style|point" → how it's going
const fixing = new Map<string, FixState>();
// an answer that came before the window knew which fix it was for (it's quick when nothing's
// in line). it's used as soon as the number comes back
const fixAnswers = new Map<number, () => void>();

function fixKey(path: string, style: NoteStyle, point: string) {
  return `${path}|${style}|${point}`;
}

function fixSlot(path: string, style: NoteStyle, point: string, at: number) {
  const slot = document.createElement("span");
  slot.className = "fix-slot";
  Object.assign(slot.dataset, { path, style, point, at: String(at) });
  fillFixSlot(slot);
  return slot;
}

// the button, or how the fix is going
function fillFixSlot(slot: HTMLElement) {
  const path = slot.dataset.path ?? "";
  const style = (slot.dataset.style ?? "short") as NoteStyle;
  const point = slot.dataset.point ?? "";
  const state = fixing.get(fixKey(path, style, point));
  if (!state) {
    slot.replaceChildren(makeButton("Fix this", "fix-this", () => startFix(path, style, point, Number(slot.dataset.at))));
    return;
  }
  const dot = document.createElement("span");
  dot.className = "naming-dot";
  dot.setAttribute("aria-hidden", "true");
  slot.replaceChildren(dot, makeText("span", "fix-working", state.words));
}

// every Fix this on the open notes shows how it's going
function showFixes() {
  for (const slot of notesBody.querySelectorAll<HTMLElement>(".fix-slot")) fillFixSlot(slot);
}

function fixWaitingWords(why: string) {
  return (waitingFor[why] ?? "Will fix it soon").replace("suggest a name", "fix it");
}

async function startFix(path: string, style: NoteStyle, point: string, at: number) {
  const key = fixKey(path, style, point);
  if (fixing.has(key) || !Number.isFinite(at)) return;
  fixing.set(key, { id: null, words: "Fixing…" });
  showFixes();
  try {
    const started = await invoke<{ id: number; when: string }>("plugin:lecture-pro|fix_note_point", { path, style, point, at });
    const state = fixing.get(key);
    if (state) {
      state.id = started.id;
      if (started.when !== "now") state.words = fixWaitingWords(started.when);
    }
    const early = fixAnswers.get(started.id);
    fixAnswers.delete(started.id);
    early?.();
  } catch (error) {
    fixing.delete(key);
    showToast(String(error), 6000);
  }
  showFixes();
}

// the fix with this number, if the window is following it
function fixFor(path: string, id: number) {
  for (const [key, state] of fixing) {
    if (state.id === id && key.startsWith(`${path}|`)) return { key, state };
  }
  return null;
}

// a finished fix, or one that came back before its number did
function whenFixKnown(path: string, id: number, then: (key: string) => void) {
  const found = fixFor(path, id);
  if (found) then(found.key);
  else fixAnswers.set(id, () => {
    const late = fixFor(path, id);
    if (late) then(late.key);
  });
}

listen<[string, number, number]>("fix-progress", (event) => {
  const [path, id] = event.payload;
  const found = fixFor(path, id);
  if (!found) return;
  found.state.words = "Fixing…";
  showFixes();
});

listen<[string, number, string]>("fix-waiting", (event) => {
  const [path, id, why] = event.payload;
  const found = fixFor(path, id);
  if (!found) return;
  found.state.words = fixWaitingWords(why);
  showFixes();
});

listen<[string, number, string]>("fix-stopped", (event) => {
  const [path, id, why] = event.payload;
  whenFixKnown(path, id, (key) => {
    fixing.delete(key);
    showFixes();
    if (why && path === currentPath) showToast(why, 7000);
  });
});

listen<[string, number, NoteStyle]>("fix-ready", (event) => {
  const [path, id] = event.payload;
  whenFixKnown(path, id, (key) => {
    fixing.delete(key);
    if (path !== currentPath) return;
    showToast("Fixed. That point now only says what was said in class", 5000);
    loadLectureNotes(path);
  });
});

// the notes as written: a first sentence, "- " points, maybe "Reminders:" with more points.
// everything goes in as text, only the math is turned into markup (by temml, which escapes)
function buildNotes(notes: string) {
  const parts: HTMLElement[] = [];
  let list: HTMLUListElement | null = null;
  for (const raw of notes.split("\n")) {
    const line = raw.trim();
    if (!line) {
      list = null;
      continue;
    }
    if (/^reminders:?$/i.test(line)) {
      const heading = document.createElement("h3");
      heading.className = "notes-heading";
      heading.textContent = "Reminders";
      parts.push(heading);
      list = null;
      continue;
    }
    if (line.startsWith("- ")) {
      if (!list) {
        list = document.createElement("ul");
        list.className = "notes-points";
        parts.push(list);
      }
      const point = document.createElement("li");
      point.append(...noteText(line.slice(2)));
      list.append(point);
      continue;
    }
    list = null;
    const paragraph = document.createElement("p");
    paragraph.className = "notes-summary";
    paragraph.append(...noteText(line));
    parts.push(paragraph);
  }
  return parts;
}

// one line of notes: words, $math$ and (12:40) times
// path: the lecture it's from, when that might not be the one that's open (Review, a test, ⌘K).
// a time there used to play the same minute of whatever lecture was open (Dec 22)
function noteText(line: string, path?: string): Node[] {
  // small models sometimes add **bold** anyway
  const text = line.replace(/\*\*(.+?)\*\*/g, "$1");
  const nodes: Node[] = [];
  const pieces = /\$([^$]+)\$|\((\d{1,3}):(\d{2})\)/g;
  let from = 0;
  for (const match of text.matchAll(pieces)) {
    if (match.index > from) nodes.push(document.createTextNode(text.slice(from, match.index)));
    if (match[1] !== undefined) {
      const math = document.createElement("span");
      math.className = "notes-math";
      math.innerHTML = temml.renderToString(match[1], { throwOnError: false });
      // a comma or period right after the math stays on its line instead of starting the next one
      const after = text.slice(match.index + match[0].length).match(/^[,.;:!?)\]]+/)?.[0];
      if (after) {
        const glued = document.createElement("span");
        glued.className = "math-glue";
        glued.append(math, after);
        nodes.push(glued);
        from = match.index + match[0].length + after.length;
        continue;
      }
      nodes.push(math);
    } else {
      const secs = Number(match[2]) * 60 + Number(match[3]);
      const time = document.createElement("button");
      time.type = "button";
      time.className = "notes-time";
      time.textContent = `${match[2]}:${match[3]}`;
      time.title = "Hear this part";
      time.addEventListener("click", (event) => {
        // on a card, the click is for the time and doesn't turn the card over too
        event.stopPropagation();
        if (path !== undefined && path !== currentPath) {
          if (assistant.open) assistant.close();
          hearMoment(path, secs);
          return;
        }
        player.currentTime = Math.max(0, secs - JUMP_EARLY_SECS);
        player.play().catch(() => {});
        followAgain();
      });
      nodes.push(time);
    }
    from = match.index + match[0].length;
  }
  // "(12:40)." would leave the period dangling after the time button
  const rest = text.slice(from);
  if (rest.trim() !== "." || from === 0) nodes.push(document.createTextNode(rest));
  return nodes;
}

// a card side that's only math, like $\frac{9}{2}$, is drawn full size. inside a line of text a
// fraction comes out tiny
function cardText(text: string, path?: string): Node[] {
  const only = text.trim().match(/^\$([^$]+)\$$/);
  if (!only) return noteText(text, path);
  const math = document.createElement("span");
  math.className = "notes-math card-math";
  math.innerHTML = temml.renderToString(only[1], { displayMode: true, throwOnError: false });
  return [math];
}

listen<[string, NoteStyle, number]>("notes-progress", (event) => {
  if (!proNames) return;
  const [path, style, progress] = event.payload;
  if (cancelling.has(jobKey("notes", path, style))) return;
  notesWriting.set(writingKey(path, style), progress);
  if (path === currentPath) drawNotes();
});

listen<[string, NoteStyle, string]>("notes-waiting", (event) => {
  if (!proNames) return;
  const [path, style, why] = event.payload;
  if (cancelling.has(jobKey("notes", path, style))) return;
  notesWriting.set(writingKey(path, style), why);
  if (path === currentPath) drawNotes();
});

listen<[string, NoteStyle]>("notes-ready", (event) => {
  if (!proNames) return;
  const [path, style] = event.payload;
  checkTooLong(path);
  cancelling.delete(jobKey("notes", path, style));
  notesWriting.delete(writingKey(path, style));
  if (path === currentPath) loadLectureNotes(path);
});

listen<[string, NoteStyle, string]>("notes-stopped", (event) => {
  if (!proNames) return;
  const [path, style, why] = event.payload;
  const key = writingKey(path, style);
  notesWriting.delete(key);
  cancelling.delete(jobKey("notes", path, style));
  // no reason means you cancelled it, so it just goes back to Write notes
  if (why) notesTrouble.set(key, why);
  if (path === currentPath) drawNotes();
});

// --- flashcards (Lecture Pro) ---
// made only when you ask (Make flashcards). one card at a time: click it (or Space) to flip,
// arrows to go through the deck. the back has the time it was said, to hear it

// mine: a card you made yourself from a line (Make card). check is the question's math for the
// calculator, checked how its answer was checked (see the checked answers section)
type Card = { front: string; back: string; at: number | null; mine?: boolean; check?: string | null; checked?: Checked | null };

const lectureCards = document.querySelector<HTMLElement>("#lecture-cards")!;
const cardsBody = document.querySelector<HTMLElement>("#cards-body")!;

let deck: Card[] | null = null;
// still asking Pro for the deck, so "No flashcards yet" doesn't flash up first
let deckLoading = false;
let cardNumber = 0;
let showingBack = false;
// path → how far along, or why it's waiting
const cardsMaking = new Map<string, number | string>();
// path → why it couldn't make them
const cardsTrouble = new Map<string, string>();

async function loadFlashcards(path: string) {
  deck = null;
  deckLoading = true;
  cardNumber = 0;
  showingBack = false;
  // the last lecture's cards come off the Flashcards tab right away
  drawRailCards();
  try {
    const cards = await invoke<Card[] | null>("plugin:lecture-pro|lecture_flashcards", { path });
    if (path !== currentPath) return;
    deck = cards && cards.length > 0 ? cards : null;
  } catch {
    if (path !== currentPath) return;
    deck = null;
  }
  deckLoading = false;
  drawCards();
}

async function askForFlashcards(path: string) {
  cancelling.delete(jobKey("cards", path));
  cardsTrouble.delete(path);
  cardsMaking.set(path, 0);
  drawCards();
  try {
    const when = await invoke<string>("plugin:lecture-pro|make_flashcards", { path });
    if (when !== "now" && cardsMaking.get(path) === 0) cardsMaking.set(path, when);
  } catch (error) {
    cardsMaking.delete(path);
    cardsTrouble.set(path, String(error));
  }
  drawCards();
}

function drawCards() {
  // the lecture's Flashcards tab shows the same deck
  drawRailCards();
  if (page !== "cards" || !studying || !currentPath) return;
  cardsBody.replaceChildren();
  studyPosition.textContent = "";
  // nothing to share until there are cards
  studyShare.hidden = !deck || cardsMaking.has(currentPath);
  for (const tab of studyModeTabs) tab.setAttribute("aria-selected", String(tab.dataset.mode === studyMode));
  const path = currentPath;
  const making = cardsMaking.get(path);

  if (making !== undefined || !deck) {
    const state = document.createElement("div");
    state.className = "notes-state";
    if (making !== undefined) {
      const dot = document.createElement("span");
      dot.className = "naming-dot";
      dot.setAttribute("aria-hidden", "true");
      const words = document.createElement("span");
      words.textContent =
        typeof making === "string"
          ? (waitingFor[making] ?? "Will make flashcards soon").replace("suggest a name", "make flashcards")
          : making > 0
            ? readingThen(making, "Making flashcards…")
            : "Making flashcards…";
      state.append(dot, words, cancelButton(() => cancelJob("cards", path)));
    } else if (!canMake(path)) {
      state.className = "";
      state.append(proOffer(path));
    } else {
      const words = document.createElement("p");
      words.textContent = cardsTrouble.get(path) ?? "No flashcards for this lecture yet. Making them takes about a minute.";
      const make = document.createElement("button");
      make.type = "button";
      make.className = "export-button";
      make.textContent = "Make flashcards";
      make.addEventListener("click", () => askForFlashcards(path));
      state.append(words, make);
    }
    cardsBody.append(state);
    return;
  }

  if (studyMode === "match") return drawMatch(deck);
  if (studyMode === "test") return drawTestTab();

  const card = deck[cardNumber];
  studyPosition.replaceChildren(makeText("strong", "", String(cardNumber + 1)), ` of ${deck.length}`);
  // both sides are drawn, back to back, and flipping turns the card over
  const flashcard = document.createElement("button");
  flashcard.type = "button";
  flashcard.className = "flashcard";
  const side = (which: "front" | "back") => {
    const face = document.createElement("div");
    face.className = `flashcard-face ${which}`;
    const label = document.createElement("span");
    label.className = "flashcard-side";
    label.textContent = which === "front" ? (card.mine ? "Your card" : "Question") : "Answer";
    const text = document.createElement("div");
    text.className = "flashcard-text";
    text.append(...cardText(which === "front" ? card.front : card.back));
    const hint = document.createElement("span");
    hint.className = "flashcard-hint";
    hint.textContent = "Click or press Space to flip";
    face.append(label, text, hint);
    return face;
  };
  flashcard.append(side("front"), side("back"));

  const controls = document.createElement("div");
  controls.className = "flashcard-controls";
  const previous = makeButton("← Previous", "study-button", () => goToCard(cardNumber - 1));
  previous.disabled = cardNumber === 0;
  const flip = makeButton("Show answer", "study-button primary", () => flashcard.click());
  const next = makeButton("Next →", "study-button", () => goToCard(cardNumber + 1));
  next.disabled = cardNumber === deck.length - 1;

  // the answer's time, only once you've turned the card over
  let time: HTMLButtonElement | null = null;
  if (card.at !== null) {
    const secs = card.at;
    time = document.createElement("button");
    time.type = "button";
    time.className = "hear-it";
    time.textContent = `Hear it at ${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;
    time.title = "Play this part of the lecture";
    time.addEventListener("click", () => {
      player.currentTime = Math.max(0, secs - JUMP_EARLY_SECS);
      player.play().catch(() => {});
      followAgain();
    });
  }
  fillControls(controls, [previous, flip, next], time);

  // how the answer was checked, under the card once it's turned over (it gives the answer away)
  const checkedLine = checkLine({ kind: "card", path, card });
  const turn = (back: boolean) => {
    showingBack = back;
    flashcard.classList.toggle("flipped", back);
    flashcard.setAttribute("aria-label", back ? `Answer: ${card.back}. Click to see the question` : `Question: ${card.front}. Click to see the answer`);
    if (time) time.hidden = !back;
    checkedLine.hidden = !back;
    flip.textContent = back ? "Show question" : "Show answer";
  };
  turn(showingBack);
  flashcard.addEventListener("click", () => turn(!showingBack));

  const stage = document.createElement("div");
  stage.className = "flashcard-stage";
  stage.append(flashcard);
  if (tooLongLectures.has(path)) cardsBody.append(tooLongNote("flashcards"));
  cardsBody.append(studyProgress(deck.length, cardNumber), stage, controls, checkedLine);

  // the answer gets the ⚠ if a number on it wasn't said. a checked one doesn't: the calculator
  // or the checker already stood behind it, and a fixed one has numbers nobody said on purpose
  if (verified(card.checked)) return;
  const checking = card;
  notSaid(path, [{ text: card.back, at: card.at }]).then(([numbers]) => {
    if (!numbers || numbers.length === 0 || deck?.[cardNumber] !== checking) return;
    flashcard.querySelector(".flashcard-face.back .flashcard-text")?.append(numberWarning(numbers));
  });
}

// --- checked answers (Lecture Pro) ---
// every card and practice question is checked before you see it: the calculator works out the
// math, and the model works the question out again on its own without seeing the key. a wrong
// key is fixed, with a note that says what the class said. you can ask about any card or
// question yourself, with Check this card or in ⌘K

// asked: what the question said, when the question itself had a misheard word and was fixed
type Checked = { how?: string; note?: string; was?: string; thought?: string; asked?: string; unsure?: boolean };
// what the helper says back: a Checked, plus the fixed answer (and question), or wrong when it
// found a mistake and nothing to put in its place
type CheckVerdict = Checked & { answer?: string; question?: string; wrong?: boolean };
type CheckTarget =
  | { kind: "card"; path: string; card: Card }
  | { kind: "question"; path: string; question: TestQuestion };
type CheckState =
  | { state: "checking"; when: string }
  | { state: "waiting"; why: string }
  | { state: "done"; verdict: CheckVerdict }
  | { state: "failed"; why: string };

// checked by something that could tell, so a number the professor didn't say isn't a ⚠
function verified(checked: Checked | null | undefined) {
  return Boolean(checked?.how) && !checked?.unsure && checked?.how !== "you";
}

const CHECKED_BY: Record<string, string> = {
  calculator: "Checked: the calculator worked out the math",
  checker: "Checked: worked out again on its own, same answer",
  both: "Checked by the calculator and worked out again",
  review: "Checked against what was said in class",
};

// the card or question as the checker gets it. a question's choices go in the order they were
// written, since the test mixed them up
function checkItem(target: CheckTarget) {
  if (target.kind === "card") {
    const card = target.card;
    return { front: card.front, back: card.back, at: card.at, check: card.check ?? null };
  }
  const question = target.question;
  return {
    kind: question.kind,
    question: question.question,
    choices: question.choices,
    answer: question.answer,
    why: question.why,
    at: question.at,
    check: question.check ?? null,
  };
}

function checkKey(target: CheckTarget) {
  return target.kind === "card" ? `card|${target.path}|${target.card.front}` : `question|${target.path}|${target.question.question}`;
}

// id → who's waiting on it. a card being checked, by checkKey → its id, so a redraw still says
// "Checking…". and what went wrong last time, by checkKey
const pendingChecks = new Map<number, { target: CheckTarget; onUpdate: (state: CheckState) => void }>();
const checkingNow = new Map<string, number>();
const checkTrouble = new Map<string, string>();

async function startCheck(target: CheckTarget, onUpdate: (state: CheckState) => void) {
  const key = checkKey(target);
  // asked again while it works on it: the same check, and this one hears about it too
  const already = checkingNow.get(key);
  if (already !== undefined) {
    const pending = pendingChecks.get(already);
    if (pending) {
      const first = pending.onUpdate;
      pending.onUpdate = (state) => {
        first(state);
        onUpdate(state);
      };
      onUpdate({ state: "checking", when: "now" });
      return;
    }
  }
  checkTrouble.delete(key);
  try {
    const started = await invoke<{ id: number; when: string } | null>("plugin:lecture-pro|check_answer", { path: target.path, item: checkItem(target) });
    if (!started) throw new Error("Checking answers needs Lecture Pro to be up to date");
    checkingNow.set(key, started.id);
    pendingChecks.set(started.id, { target, onUpdate });
    onUpdate({ state: "checking", when: started.when });
  } catch (error) {
    checkTrouble.set(key, String(error));
    onUpdate({ state: "failed", why: String(error) });
  }
}

function checkedFrom(verdict: CheckVerdict): Checked {
  return { how: verdict.how, note: verdict.note, was: verdict.was, thought: verdict.thought, asked: verdict.asked, unsure: Boolean(verdict.unsure || verdict.wrong) };
}

// a verdict on what's on the screen right now: the deck, today's review, the test. Pro has
// already saved it
function applyVerdict(target: CheckTarget, verdict: CheckVerdict) {
  const checked = checkedFrom(verdict);
  const fixed = verdict.answer && !verdict.wrong ? verdict.answer : null;
  const reworded = verdict.question && !verdict.wrong ? verdict.question : null;
  if (target.kind === "card") {
    const { front, back } = target.card;
    const update = (card: { front: string; back: string; checked?: Checked | null }) => {
      if (card.front !== front || card.back !== back) return;
      if (fixed) card.back = fixed;
      if (reworded) card.front = reworded;
      card.checked = checked;
    };
    if (currentPath === target.path) deck?.forEach(update);
    reviewRun?.cards.forEach((card) => card.path === target.path && update(card));
  } else {
    const { question, answer } = target.question;
    testRun?.questions.forEach((asked, index) => {
      if (asked.path !== target.path || asked.question !== question || asked.answer !== answer) return;
      // a multiple choice fix has to be one of its choices
      if (fixed && (asked.kind !== "choice" || asked.choices.includes(fixed))) {
        if (asked.answer !== fixed) asked.why = checked.note ?? null;
        asked.answer = fixed;
        const yours = testRun!.answers[index];
        if (yours.checked && yours.picked !== null && asked.kind !== "short") yours.right = yours.picked === asked.answer;
      }
      if (reworded && asked.kind !== "choice") asked.question = reworded;
      asked.checked = checked;
    });
  }
}

function redrawChecked() {
  if (page === "cards" && reviewing) drawReview();
  else if (page === "cards" && studying) drawCards();
  if (page === "tests" && testRun && !showingResults) drawTestRun();
}

listen<[string, number, CheckVerdict]>("check-answered", (event) => {
  const [, id, verdict] = event.payload;
  const pending = pendingChecks.get(id);
  pendingChecks.delete(id);
  if (!pending) return;
  checkingNow.delete(checkKey(pending.target));
  applyVerdict(pending.target, verdict);
  pending.onUpdate({ state: "done", verdict });
});

listen<[string, number, string]>("check-stopped", (event) => {
  const [, id, why] = event.payload;
  const pending = pendingChecks.get(id);
  pendingChecks.delete(id);
  if (!pending) return;
  const key = checkKey(pending.target);
  checkingNow.delete(key);
  // no reason means it was cancelled
  const said = why || "The check was stopped";
  checkTrouble.set(key, said);
  pending.onUpdate({ state: "failed", why: said });
});

listen<[string, number, string]>("check-waiting", (event) => {
  const [, id, why] = event.payload;
  pendingChecks.get(id)?.onUpdate({ state: "waiting", why });
});

// a lecture's older cards were checked in the background: the deck updates where it is, on
// the card you're on
listen<string>("deck-checked", async (event) => {
  if (!proNames) return;
  const path = event.payload;
  const needed = (currentPath === path && deck) || reviewRun?.cards.some((card) => card.path === path);
  if (!needed) {
    if (page === "cards" && !studying && !reviewing) drawDecks();
    return;
  }
  let cards: Card[] | null = null;
  try {
    cards = await invoke<Card[] | null>("plugin:lecture-pro|lecture_flashcards", { path });
  } catch {
    return;
  }
  const fresh = new Map((cards ?? []).map((card) => [card.front, card]));
  if (currentPath === path && deck) {
    const showing = deck[cardNumber];
    deck = cards && cards.length > 0 ? cards : null;
    if (deck) {
      const at = showing ? deck.findIndex((card) => card.front === showing.front) : -1;
      cardNumber = at >= 0 ? at : Math.min(cardNumber, deck.length - 1);
    }
  }
  reviewRun?.cards.forEach((card) => {
    const now = card.path === path ? fresh.get(card.front) : undefined;
    if (!now) return;
    card.back = now.back;
    card.checked = now.checked;
  });
  redrawChecked();
});

listen<string>("questions-checked", async (event) => {
  const path = event.payload;
  await loadPracticeReady([path]);
  if (page === "tests" && !testRun) showTestReadiness();
  redrawTestTab(path);
});

// a fix you think was wrong: the class's answer goes back
async function keepClassAnswer(target: CheckTarget) {
  const item = target.kind === "card" ? { front: target.card.front, back: target.card.back } : { question: target.question.question, answer: target.question.answer };
  try {
    await invoke("plugin:lecture-pro|keep_class_answer", { path: target.path, item });
  } catch (error) {
    showToast(String(error), 5000);
    return false;
  }
  const kept: Checked = { how: "you", note: "You kept the class's answer." };
  if (target.kind === "card") {
    const { front, back } = target.card;
    const was = target.card.checked?.was;
    const restore = (card: { front: string; back: string; checked?: Checked | null }) => {
      if (card.front !== front || card.back !== back || !was) return;
      card.back = was;
      card.checked = kept;
    };
    if (currentPath === target.path) deck?.forEach(restore);
    reviewRun?.cards.forEach((card) => card.path === target.path && restore(card));
  } else {
    const asked = target.question;
    const was = asked.checked?.was;
    testRun?.questions.forEach((question, index) => {
      if (question.path !== target.path || question.question !== asked.question || question.answer !== asked.answer || !was) return;
      question.answer = was;
      question.why = null;
      question.checked = kept;
      const yours = testRun!.answers[index];
      if (yours.checked && yours.picked !== null && question.kind !== "short") yours.right = yours.picked === question.answer;
    });
  }
  redrawChecked();
  return true;
}

// under a card's answer, or a question once it's answered: how it was checked, and a button to
// check it again yourself. a fixed one says what the class said, with a way to keep that instead
function checkLine(target: CheckTarget) {
  const line = document.createElement("div");
  line.className = "check-line";
  const checked = target.kind === "card" ? target.card.checked : target.question.checked;
  const key = checkKey(target);
  if ((checked?.was || checked?.asked) && checked.how !== "you") {
    const fixed = document.createElement("div");
    fixed.className = "check-fixed";
    const said = document.createElement("span");
    said.append(makeText("strong", "", "Corrected. "));
    if (checked.was) said.append("The class said ", ...cardText(checked.was));
    // the question had a misheard word, like "second x" for "sec x"
    if (checked.asked) said.append(checked.was ? ". The question said " : "The question said ", ...cardText(checked.asked));
    fixed.append(said);
    if (checked.note) fixed.append(noteSpan(checked.note));
    if (checked.was) fixed.append(makeButton("Keep the class's answer", "check-keep", () => keepClassAnswer(target)));
    line.append(fixed);
  } else if (checked?.unsure) {
    const unsure = document.createElement("div");
    unsure.className = "check-unsure";
    unsure.append(makeText("strong", "", "⚠ Couldn't double-check this one. "));
    if (checked.note) unsure.append(noteSpan(checked.note));
    if (checked.thought) {
      const thought = document.createElement("span");
      thought.className = "check-why";
      thought.append("The checker got ", ...cardText(checked.thought));
      unsure.append(thought);
    }
    line.append(unsure);
  } else if (checked?.how && CHECKED_BY[checked.how]) {
    const ok = makeText("span", "check-ok", `✓ ${CHECKED_BY[checked.how]}`);
    if (checked.note) ok.title = checked.note;
    line.append(ok);
  }
  const busy = checkingNow.has(key);
  const label = target.kind === "card" ? "Check this card" : "Check this question";
  const again = makeButton(busy ? "Checking…" : label, "check-button", () => {
    startCheck(target, (state) => {
      if (state.state !== "checking") redrawChecked();
      else again.textContent = "Checking…";
      if (state.state === "done") showToast(verdictSummary(state.verdict), 4000);
    });
    again.disabled = true;
    again.textContent = "Checking…";
  });
  again.disabled = busy;
  again.title = "Works it out again on its own and compares with the answer";
  line.append(again);
  const trouble = checkTrouble.get(key);
  if (trouble && !busy) line.append(makeText("span", "check-trouble", trouble));
  return line;
}

// a checker's note, with its math drawn
function noteSpan(note: string) {
  const span = document.createElement("span");
  span.className = "check-why";
  span.append(...noteText(note));
  return span;
}

// a line on how a check came out, for a toast and ⌘K
function verdictSummary(verdict: CheckVerdict) {
  if (verdict.wrong) return "This one looks wrong, and the checker couldn't find the right answer.";
  if (verdict.answer && !verdict.was && verdict.question) return "The question had a misheard word, so it's been fixed.";
  if (verdict.answer) return "The class's answer was wrong, so it's been corrected.";
  if (verdict.unsure) return "The checker couldn't settle this one either way.";
  return "Checked: the answer is right.";
}

// --- studying: Flip cards, Match, and a quick Practice test from this lecture ---

type StudyMode = "flip" | "match" | "test";
let studyMode: StudyMode = "flip";
const studyModeTabs = [...document.querySelectorAll<HTMLButtonElement>("#study-modes [data-mode]")];
const studyPosition = document.querySelector<HTMLElement>("#study-position")!;
const studyShare = document.querySelector<HTMLButtonElement>("#study-share")!;

for (const tab of studyModeTabs) {
  tab.addEventListener("click", () => {
    studyMode = tab.dataset.mode as StudyMode;
    // coming back to Match starts a fresh round
    if (studyMode === "match") matchGame = null;
    stopMatchClock();
    drawCards();
  });
}

// a dot per card: done, the one you're on, still to go. a long deck gets a bar instead
function studyProgress(total: number, at: number) {
  const progress = document.createElement("div");
  progress.className = "study-progress";
  progress.setAttribute("aria-hidden", "true");
  if (total > 30) {
    const fill = document.createElement("span");
    fill.className = "study-bar";
    fill.style.width = `${((at + 1) / total) * 100}%`;
    progress.classList.add("long");
    progress.append(fill);
    return progress;
  }
  for (let i = 0; i < total; i++) {
    progress.append(makeText("span", i < at ? "study-dot done" : i === at ? "study-dot now" : "study-dot", ""));
  }
  return progress;
}

// Match: up to six cards and their answers, mixed up. click one, then the one that goes with
// it. a right pair clears, a wrong one flashes. the clock starts on the first click, and the
// best time for each deck is kept.
// nothing on a tile is ever cut off or needs scrolling, since reading is the slow part of a
// speed game: the board fills the room the window has, the words on each tile shrink until
// they fit, and a card too long for a tile even at the smallest size sits the round out (Flip
// cards shows it whole). a wordy deck gets fewer, bigger tiles

type MatchTile = { text: string; pair: number; id: number; size: number };
type MatchGame = {
  path: string;
  tiles: MatchTile[];
  picked: number | null;
  matched: Set<number>;
  wrong: number[];
  startedAt: number;
  finishedMs: number;
  // cards in the deck too long for the tiles
  leftOut: number;
  // the room it was dealt for ("" if it was dealt before the board could be measured), its
  // columns, and how short its tiles can get (taller when the window was too small for the cards)
  dealtFor: string;
  cols: number;
  shortestTile: number;
  // the tile size the words were last fitted to, so a click doesn't measure them all again
  fittedTo: string;
};
let matchGame: MatchGame | null = null;
let matchClock = 0;
// the tile to put the keyboard back on after the board is drawn again
let matchFocus: number | null = null;
let matchWatch: ResizeObserver | null = null;

const MATCH_GAP = 12;
const SHORTEST_TILE = 88;
const TALLEST_TILE = 160;
// what size the words on a tile can be, biggest first
const TILE_FONT_SIZES = [15, 14, 13, 12];
// the hint under the board and the bottom of the page
const BELOW_BOARD = 96;

type MatchRoom = { width: number; height: number; cols: number };
type MatchLayout = { cols: number; tileWidth: number; tileHeight: number; roomy: boolean };

function shuffled<T>(items: T[]) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

// how much room the board has: the width it's given and the height left in the window
function matchRoom(board: HTMLElement): MatchRoom | null {
  const app = board.closest<HTMLElement>(".app");
  const width = board.clientWidth;
  // not on screen yet
  if (!app || width === 0) return null;
  const top = board.getBoundingClientRect().top - app.getBoundingClientRect().top + app.scrollTop;
  const cols = width >= 600 ? 4 : width >= 400 ? 3 : 2;
  return { width, height: app.clientHeight - top - BELOW_BOARD, cols };
}

function roomKey(room: MatchRoom) {
  return `${room.width} ${Math.round(room.height)}`;
}

function matchLayout(room: MatchRoom, pairs: number, shortest = SHORTEST_TILE): MatchLayout {
  const tiles = pairs * 2;
  let cols = room.cols;
  // a short last row looks unfinished, so one column fewer when that fills every row without adding one
  if (cols > 2 && tiles % cols !== 0 && tiles % (cols - 1) === 0 && Math.ceil(tiles / (cols - 1)) === Math.ceil(tiles / cols)) cols -= 1;
  const rows = Math.ceil(tiles / cols);
  const each = (room.height - (rows - 1) * MATCH_GAP) / rows;
  return {
    cols,
    tileWidth: (room.width - (cols - 1) * MATCH_GAP) / cols,
    tileHeight: Math.round(Math.min(TALLEST_TILE, Math.max(shortest, each))),
    // false when this many rows would run past the bottom of the window
    roomy: each >= SHORTEST_TILE,
  };
}

// how many pairs to try, most first. each one fills whole rows
function pairCounts(cols: number) {
  if (cols === 4) return [6, 4, 2];
  if (cols === 3) return [6, 3];
  return [4, 3, 2];
}

// a hidden tile the size of the real ones, to try words in
function matchRuler(board: HTMLElement, layout: MatchLayout) {
  const tile = document.createElement("div");
  tile.className = "match-tile match-ruler";
  tile.style.width = `${layout.tileWidth}px`;
  tile.style.height = `${layout.tileHeight}px`;
  tile.style.minHeight = "0";
  const words = document.createElement("span");
  words.className = "match-text";
  tile.append(words);
  board.append(tile);
  const style = getComputedStyle(tile);
  const wide = tile.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  const tall = tile.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
  const tried = new Map<string, number>();
  return {
    // the biggest size the words fit at, or 0 when they don't fit at all
    sizeFor(text: string) {
      const known = tried.get(text);
      if (known !== undefined) return known;
      words.replaceChildren(...cardText(text));
      let fits = 0;
      for (const size of TILE_FONT_SIZES) {
        words.style.fontSize = `${size}px`;
        // math can't wrap, so a long formula is too wide rather than too tall
        if (words.offsetHeight <= tall + 0.5 && words.scrollWidth <= wide + 0.5) {
          fits = size;
          break;
        }
      }
      tried.set(text, fits);
      return fits;
    },
    remove: () => tile.remove(),
  };
}

// up to `most` cards that can be told apart. two with the same words on a side couldn't be,
// so only the first one plays
function differentCards(cards: Card[], most: number) {
  const seen = new Set<string>();
  const picked: Card[] = [];
  for (const card of cards) {
    if (picked.length === most) break;
    const front = card.front.trim().toLowerCase();
    const back = card.back.trim().toLowerCase();
    if (seen.has(front) || seen.has(back)) continue;
    seen.add(front);
    seen.add(back);
    picked.push(card);
  }
  return picked;
}

function dealtGame(picked: Card[], leftOut: number, room: MatchRoom | null, shortestTile = SHORTEST_TILE): MatchGame {
  const tiles = shuffled(
    picked.flatMap((card, pair) => [
      { text: card.front, pair, id: pair * 2, size: 0 },
      { text: card.back, pair, id: pair * 2 + 1, size: 0 },
    ]),
  );
  return {
    path: currentPath,
    tiles,
    picked: null,
    matched: new Set(),
    wrong: [],
    startedAt: 0,
    finishedMs: 0,
    leftOut,
    dealtFor: room ? roomKey(room) : "",
    cols: room?.cols ?? 4,
    shortestTile,
    fittedTo: "",
  };
}

// deals a round sized to the board. null when not even two cards fit on a tile
function newMatchGame(cards: Card[], board: HTMLElement): MatchGame | null {
  const mixed = shuffled(cards);
  const room = matchRoom(board);
  // dealt again once the board is on screen and can be measured
  if (!room) return dealtGame(differentCards(mixed, 6), 0, null);

  // a small deck plays all of its cards, so it isn't held to a full board
  const available = differentCards(mixed, Infinity).length;
  const counts = pairCounts(room.cols);
  let best: { picked: Card[]; leftOut: number } | null = null;
  for (const [i, pairs] of counts.entries()) {
    const layout = matchLayout(room, pairs);
    // this many rows would need scrolling, so try fewer
    if (!layout.roomy && i < counts.length - 1) continue;
    const ruler = matchRuler(board, layout);
    const fitting = mixed.filter((card) => ruler.sizeFor(card.front) > 0 && ruler.sizeFor(card.back) > 0);
    ruler.remove();
    const picked = differentCards(fitting, pairs);
    const leftOut = cards.length - fitting.length;
    if (picked.length >= Math.min(pairs, available)) return dealtGame(picked, leftOut, room);
    if (!best || picked.length > best.picked.length) best = { picked, leftOut };
  }
  if (best && best.picked.length >= 2) return dealtGame(best.picked, best.leftOut, room);

  // a small window more than long cards: the tallest tiles, even if the page has to scroll a bit
  const pairs = counts[counts.length - 1];
  const ruler = matchRuler(board, matchLayout(room, pairs, TALLEST_TILE));
  const fitting = mixed.filter((card) => ruler.sizeFor(card.front) > 0 && ruler.sizeFor(card.back) > 0);
  ruler.remove();
  const picked = differentCards(fitting, pairs);
  if (picked.length < 2) return null;
  return dealtGame(picked, cards.length - fitting.length, room, TALLEST_TILE);
}

// sizes the board to its room and works out each tile's word size. false when a round nobody
// has started no longer fits the window and should be dealt again
function sizeMatch(board: HTMLElement) {
  const game = matchGame;
  const room = matchRoom(board);
  if (!game || !room) return true;
  const layout = matchLayout(room, game.tiles.length / 2, game.shortestTile);
  const fittedTo = `${layout.cols} ${Math.round(layout.tileWidth)} ${layout.tileHeight}`;
  if (fittedTo !== game.fittedTo) {
    const ruler = matchRuler(board, layout);
    for (const tile of game.tiles) tile.size = ruler.sizeFor(tile.text);
    ruler.remove();
    game.fittedTo = fittedTo;
  }
  board.style.gridTemplateColumns = `repeat(${layout.cols}, minmax(0, 1fr))`;
  board.style.setProperty("--tile-height", `${layout.tileHeight}px`);
  const started = game.startedAt > 0 || game.finishedMs > 0;
  // dealing again for the same room it was dealt for would only deal the same round again
  if (started || roomKey(room) === game.dealtFor) return true;
  return Boolean(game.dealtFor) && room.cols === game.cols && game.tiles.every((tile) => tile.size > 0);
}

function showTileSizes(board: HTMLElement) {
  if (!matchGame) return;
  for (const button of board.querySelectorAll<HTMLElement>(".match-tile[data-tile]")) {
    const tile = matchGame.tiles.find((each) => each.id === Number(button.dataset.tile));
    const words = button.querySelector<HTMLElement>(".match-text");
    // a tile the window got too small for mid-round gets the smallest words and grows to fit them
    if (tile && words) words.style.fontSize = `${tile.size || TILE_FONT_SIZES[TILE_FONT_SIZES.length - 1]}px`;
  }
}

// a bigger or smaller window gets bigger or smaller tiles
function watchMatchRoom(board: HTMLElement) {
  matchWatch?.disconnect();
  const app = board.closest<HTMLElement>(".app");
  if (!app) return;
  let waiting = 0;
  matchWatch = new ResizeObserver(() => {
    cancelAnimationFrame(waiting);
    waiting = requestAnimationFrame(() => {
      if (!board.isConnected) {
        matchWatch?.disconnect();
        return;
      }
      if (sizeMatch(board)) return showTileSizes(board);
      matchGame = null;
      drawCards();
    });
  });
  matchWatch.observe(app);
}

function matchBestKey(path: string) {
  return `matchBest:${path.slice(path.lastIndexOf("/") + 1)}`;
}

function matchBest(path: string) {
  try {
    return Number(localStorage.getItem(matchBestKey(path))) || 0;
  } catch {
    return 0;
  }
}

function stopMatchClock() {
  clearInterval(matchClock);
  matchClock = 0;
}

function showMatchClock() {
  if (!matchGame) return;
  const playing = page === "cards" && studying && studyMode === "match";
  if (!playing) return stopMatchClock();
  const ms = matchGame.finishedMs || (matchGame.startedAt ? Date.now() - matchGame.startedAt : 0);
  studyPosition.replaceChildren(makeText("strong", "", formatTime(ms)));
}

function drawMatch(cards: Card[]) {
  const different = new Set(cards.map((card) => card.back.trim().toLowerCase())).size;
  if (cards.length < 2 || different < 2) {
    cardsBody.append(makeText("p", "match-hint", "Match needs at least two cards in the deck."));
    return;
  }
  const head = document.createElement("div");
  head.className = "match-head";
  const board = document.createElement("div");
  board.className = "match-board";
  // the board goes on the page first so its room can be measured
  cardsBody.append(head, board);

  const started = matchGame ? matchGame.startedAt > 0 || matchGame.finishedMs > 0 : false;
  // a different deck, the first time, or dealt before it could be measured: a new round
  if (!matchGame || matchGame.path !== currentPath || (!matchGame.dealtFor && !started)) matchGame = newMatchGame(cards, board);
  // the window changed while you were away and the round hasn't started: deal it again
  if (matchGame && !sizeMatch(board)) {
    matchGame = newMatchGame(cards, board);
    if (matchGame) sizeMatch(board);
  }
  if (!matchGame) {
    head.remove();
    board.remove();
    cardsBody.append(
      makeText("p", "match-hint", "These cards are too long for Match tiles. Flip cards shows them in full."),
      makeButton("Flip cards", "study-button", () => studyModeTabs.find((tab) => tab.dataset.mode === "flip")?.click()),
    );
    return;
  }
  const game = matchGame;
  const pairs = game.tiles.length / 2;
  head.append(makeText("h3", "match-title", "Match each one to its answer"), makeText("span", "match-count", `${game.matched.size} of ${pairs} matched`));

  for (const tile of game.tiles) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "match-tile";
    button.dataset.tile = String(tile.id);
    const done = game.matched.has(tile.pair);
    button.classList.toggle("done", done);
    button.classList.toggle("picked", game.picked === tile.id);
    button.classList.toggle("wrong", game.wrong.includes(tile.id));
    button.disabled = done;
    const words = document.createElement("span");
    words.className = "match-text";
    words.append(...cardText(tile.text));
    button.append(words);
    button.addEventListener("click", (event) => {
      // from the keyboard (no mouse click): keep its place once the board is drawn again
      matchFocus = event.detail === 0 ? tile.id : null;
      pickMatchTile(tile);
    });
    board.append(button);
  }
  showTileSizes(board);
  watchMatchRoom(board);

  let playAgain: HTMLButtonElement | null = null;
  if (game.finishedMs) {
    const best = matchBest(game.path);
    const done = document.createElement("div");
    done.className = "match-done";
    playAgain = makeButton("Play again", "study-button primary", () => {
      matchGame = newMatchGame(cards, board);
      drawCards();
    });
    done.append(
      makeText("strong", "match-done-time", `All matched in ${formatTime(game.finishedMs)}`),
      makeText("span", "match-best", best && best < game.finishedMs ? `Your best is ${formatTime(best)}` : "Your best time for this deck"),
      playAgain,
    );
    cardsBody.append(done);
  } else {
    let hint = `Click a card, then the one that goes with it. ${pairs} cards from this deck, mixed.`;
    if (game.leftOut === 1) hint += " 1 long card is left out because it doesn't fit on a tile. Flip cards shows it in full.";
    if (game.leftOut > 1) hint += ` ${game.leftOut} long cards are left out because they don't fit on a tile. Flip cards shows them in full.`;
    cardsBody.append(makeText("p", "match-hint", hint));
  }

  if (matchFocus !== null) {
    const buttons = [...board.querySelectorAll<HTMLButtonElement>(".match-tile[data-tile]")];
    const at = Math.max(0, buttons.findIndex((button) => Number(button.dataset.tile) === matchFocus));
    // a matched tile can't hold the keyboard, so the next one still open does
    const next = [...buttons.slice(at), ...buttons.slice(0, at)].find((button) => !button.disabled);
    (next ?? playAgain)?.focus();
    matchFocus = null;
  }
  showMatchClock();
}

function pickMatchTile(tile: MatchTile) {
  const game = matchGame;
  if (!game || game.finishedMs || game.matched.has(tile.pair)) return;
  if (!game.startedAt) {
    game.startedAt = Date.now();
    stopMatchClock();
    matchClock = window.setInterval(showMatchClock, 500);
  }
  game.wrong = [];
  if (game.picked === null || game.picked === tile.id) {
    // first of a pair, or the same one again to put it back
    game.picked = game.picked === tile.id ? null : tile.id;
  } else {
    const first = game.tiles.find((other) => other.id === game.picked)!;
    if (first.pair === tile.pair) {
      game.matched.add(tile.pair);
    } else {
      game.wrong = [first.id, tile.id];
      // the red goes away on its own if you don't click again
      setTimeout(() => {
        if (matchGame === game && game.wrong.includes(tile.id)) {
          game.wrong = [];
          if (page === "cards" && studyMode === "match") {
            const focused = (document.activeElement as HTMLElement | null)?.dataset?.tile;
            if (focused !== undefined) matchFocus = Number(focused);
            drawCards();
          }
        }
      }, 700);
    }
    game.picked = null;
  }
  if (game.matched.size === game.tiles.length / 2) {
    game.finishedMs = Date.now() - game.startedAt;
    stopMatchClock();
    const best = matchBest(game.path);
    if (!best || game.finishedMs < best) {
      try {
        localStorage.setItem(matchBestKey(game.path), String(game.finishedMs));
      } catch {
        // it just won't remember the best
      }
    }
  }
  drawCards();
}

// Practice test: a quick test from this lecture, right here. Practice tests has the rest
// (which kinds, how long, more lectures at once)
const QUICK_TEST = 10;

function drawTestTab() {
  const path = currentPath;
  const panel = document.createElement("div");
  panel.className = "test-tab";
  const words = makeText("p", "test-tab-words", "");
  const buttons = document.createElement("div");
  buttons.className = "test-tab-buttons";
  const choose = () => makeButton("Choose kinds and length", "study-button", () => openTests("one", path));
  panel.append(makeText("h3", "test-tab-title", "Practice test"), words, buttons);
  cardsBody.append(panel);

  if (!proNames) {
    words.textContent = "Practice tests come with Lecture Pro.";
    buttons.append(makeButton("See what Pro adds", "study-button primary", () => openPro()));
    return;
  }
  // a test you're partway through comes first, so it isn't thrown away by accident
  if (testUnfinished()) {
    const run = testRun!;
    const done = run.answers.filter((answer) => answer.checked || answer.skipped).length;
    words.textContent = `You're partway through “${run.title}”, ${done} of ${run.questions.length} done.`;
    buttons.append(
      makeButton("Back to your test", "study-button primary", () => setPage("tests")),
      makeButton("Start one from this lecture instead", "study-button", () => startQuickTest(path)),
    );
    return;
  }
  const making = practiceMaking.get(path);
  if (making !== undefined) {
    const dot = document.createElement("span");
    dot.className = "naming-dot";
    dot.setAttribute("aria-hidden", "true");
    const why = typeof making === "string" ? waitingFor[making] : undefined;
    words.replaceChildren(
      dot,
      why
        ? why.replace("suggest a name", "get questions ready")
        : typeof making === "number" && making > 0
          ? readingThen(making, "Writing questions…")
          : "Getting questions ready… about a minute. You can keep studying.",
    );
    buttons.append(cancelButton(() => cancelJob("practice", path)));
    return;
  }
  if (!practiceReady.has(path)) {
    words.textContent = "Checking for questions…";
    loadPracticeReady([path]).then(() => {
      if (page !== "cards" || studyMode !== "test" || currentPath !== path) return;
      if (practiceReady.has(path)) {
        drawCards();
      } else if (words.isConnected) {
        words.textContent = "Couldn't check this lecture for questions.";
        buttons.append(choose());
      }
    });
    return;
  }
  const count = practiceReady.get(path);
  if (count == null) {
    if (!canMake(path)) {
      words.replaceWith(proOffer(path));
      buttons.remove();
      return;
    }
    const trouble = practiceTrouble.get(path);
    words.textContent = trouble
      ? `Couldn't make questions last time. ${trouble}`
      : "No questions for this lecture yet. Getting them ready takes about a minute on your Mac.";
    buttons.append(
      makeButton(trouble ? "Try again" : "Get questions ready", "study-button primary", () => {
        const preparing = prepareTests([path]);
        // "getting ready" shows right away, not when Pro answers
        drawCards();
        preparing.then(() => redrawTestTab(path));
      }),
    );
    return;
  }
  if (count === 0) {
    words.textContent = "Nothing in this lecture made a good question. Flip cards still works.";
    return;
  }
  const size = Math.min(QUICK_TEST, count);
  words.textContent =
    count <= QUICK_TEST
      ? `${countOf(count, "question")} from this lecture, one at a time, then a score and the parts to go back over.`
      : `${count} questions ready. A quick test asks ${QUICK_TEST} of them, one at a time, then shows the parts to go back over.`;
  buttons.append(makeButton(`Start ${size === 8 ? "an" : "a"} ${size}-question test`, "study-button primary", () => startQuickTest(path)), choose());
}

// a test was started and still has questions left
function testUnfinished() {
  return Boolean(testRun && !showingResults && testRun.answers.some((answer) => !answer.checked && !answer.skipped));
}

async function startQuickTest(path: string) {
  const count = practiceReady.get(path) ?? 0;
  if (count <= 0) return;
  const lecture = allLectures.find((other) => other.path === path);
  try {
    const started = await beginTest([path], Math.min(QUICK_TEST, count), TEST_KINDS, [], lecture ? lectureName(lecture) : "This lecture", []);
    if (!started) {
      showToast("This lecture's questions couldn't be read. Try Practice tests.", 5000);
      return;
    }
    // the page remembers which lecture, for Try again and the setup afterwards
    testCover = "one";
    testLecture = path;
    testCourse = courseFolderOf(path);
    setPage("tests");
  } catch (error) {
    showToast(String(error), 5000);
  }
}

// the Flashcards tab next to a lecture: how many, Study them, and a quick look at each card.
// click a question to see its answer
// the card you opened last in a lecture's Flashcards tab, for ⌘K's "check this card"
let railCardOpen: Card | null = null;

function drawRailCards() {
  cardsTabCount.textContent = deck ? String(deck.length) : "";
  railCardOpen = null;
  if (view !== "cards" || !currentPath) return;
  const path = currentPath;
  const making = cardsMaking.get(path);
  railCards.replaceChildren();
  if (deckLoading && making === undefined) return;

  if (making !== undefined || !deck) {
    const state = document.createElement("div");
    state.className = "notes-state";
    if (making !== undefined) {
      const dot = document.createElement("span");
      dot.className = "naming-dot";
      dot.setAttribute("aria-hidden", "true");
      const words = document.createElement("span");
      words.textContent =
        typeof making === "string"
          ? (waitingFor[making] ?? "Will make flashcards soon").replace("suggest a name", "make flashcards")
          : making > 0
            ? readingThen(making, "Making flashcards…")
            : "Making flashcards…";
      state.append(dot, words, cancelButton(() => cancelJob("cards", path)));
    } else if (!canMake(path)) {
      state.className = "";
      state.append(proOffer(path));
    } else {
      const words = document.createElement("p");
      words.textContent = cardsTrouble.get(path) ?? "No flashcards for this lecture yet. Making them takes about a minute.";
      const make = makeButton("Make flashcards", "export-button", () => askForFlashcards(path));
      state.append(words, make);
    }
    railCards.append(state);
    return;
  }

  const lecture = allLectures.find((other) => other.path === path);
  const head = document.createElement("div");
  head.className = "rail-cards-head";
  head.append(makeText("span", "rail-cards-count", deck.length === 1 ? "1 card" : `${deck.length} cards`));
  const buttons = document.createElement("div");
  buttons.className = "rail-cards-buttons";
  if (lecture) buttons.append(makeButton("Study them", "home-button primary", () => studyFromHome(lecture)));
  buttons.append(makeButton("Practice test", "home-button", () => openTests("one", path)));
  head.append(buttons);

  const list = document.createElement("ol");
  list.className = "rail-card-list";
  for (const card of deck) {
    const item = document.createElement("li");
    const question = document.createElement("button");
    question.type = "button";
    question.className = "rail-card";
    question.setAttribute("aria-expanded", "false");
    const front = document.createElement("span");
    front.className = "rail-card-front";
    front.append(...noteText(card.front));
    const back = document.createElement("span");
    back.className = "rail-card-back";
    back.hidden = true;
    back.append(...noteText(card.back));
    if (card.mine) question.prepend(makeText("span", "rail-card-mine", "Yours"));
    question.append(front, back);
    question.addEventListener("click", () => {
      back.hidden = !back.hidden;
      question.setAttribute("aria-expanded", String(!back.hidden));
      // ⌘K's "check this card" means the one you just opened
      railCardOpen = back.hidden ? null : card;
    });
    item.append(question);
    if (card.mine) {
      const remove = makeButton("Remove", "rail-card-remove", async () => {
        remove.disabled = true;
        try {
          await invoke("plugin:lecture-pro|remove_my_card", { path, front: card.front, back: card.back });
          if (path === currentPath) loadFlashcards(path);
        } catch (error) {
          showToast(String(error));
          remove.disabled = false;
        }
      });
      remove.setAttribute("aria-label", "Remove this card you made");
      item.append(remove);
    }
    list.append(item);
  }
  if (tooLongLectures.has(path)) railCards.append(tooLongNote("flashcards"));
  railCards.append(head, list);
}

function goToCard(number: number) {
  if (!deck) return;
  cardNumber = Math.max(0, Math.min(deck.length - 1, number));
  showingBack = false;
  drawCards();
  cardsBody.querySelector<HTMLElement>(".flashcard")?.focus();
}

// --- the Flashcards page: every deck, by course. pick one to study it ---

const deckList = document.querySelector<HTMLElement>("#deck-list")!;
const deckGroups = document.querySelector<HTMLElement>("#deck-groups")!;
const decksSummary = document.querySelector<HTMLElement>("#decks-summary")!;
const studyTitle = document.querySelector<HTMLElement>("#study-title")!;
const studyBack = document.querySelector<HTMLButtonElement>("#study-back")!;

// a deck is open on the Flashcards page
let studying = false;
// so an older, slower draw doesn't land on top of a newer one
let decksDrawn = 0;

async function drawDecks() {
  reviewSection.hidden = !reviewing;
  if (reviewing) {
    deckList.hidden = true;
    lectureCards.hidden = true;
    // a deck being made in the background doesn't redraw the card you're on
    if (!reviewBody.hasChildNodes()) drawReview();
    return;
  }
  deckList.hidden = studying;
  lectureCards.hidden = !studying;
  if (studying) {
    drawCards();
    return;
  }
  const drawing = ++decksDrawn;
  if (!proNames) {
    deckGroups.replaceChildren();
    decksSummary.textContent = "Flashcards come with Lecture Pro. It makes a deck from each lecture.";
    return;
  }

  // every deck's size in one call, by file name
  let sizes: Record<string, number> = {};
  try {
    sizes = (await invoke<Record<string, number> | null>("plugin:lecture-pro|deck_counts")) ?? {};
  } catch {
    // shown as no decks yet, and tried again next time
  }
  if (drawing !== decksDrawn || studying || reviewing) return;
  deckSizes = new Map(allLectures.map((lecture) => [lecture.path, sizes[fileOf(lecture.path)] ?? 0]));
  drawDeckBoxes();
}

// --- the decks, organized for a big library: a box per section (newest first, like the practice
// test picker), course by course. only the open boxes draw their decks, so hundreds of lectures
// stay quick. which boxes are open is remembered ---

type DeckBox = { key: string; title: string; decks: { lecture: LectureSummary; count: number }[]; newest: number };

const deckBar = document.querySelector<HTMLElement>("#deck-bar")!;
const deckFind = document.querySelector<HTMLInputElement>("#deck-find")!;
const deckAll = document.querySelector<HTMLButtonElement>("#deck-all")!;
// lecture path → its deck's size, from the last deck_counts
let deckSizes = new Map<string, number>();
let deckBoxCount = 0;

function fileOf(path: string) {
  return path.slice(path.lastIndexOf("/") + 1);
}

// "Unit 6 › 6.1" in its course, or the course itself for decks right in it
function deckBoxTitle(folder: string | null) {
  if (!folder) return "Not in a course";
  const slash = folder.indexOf("/");
  return slash < 0 ? "Not in a unit or section" : placeLabel(folder.slice(slash + 1));
}

function savedOpenDecks(): Set<string> | null {
  try {
    const saved = JSON.parse(localStorage.getItem("decksOpen") ?? "null");
    return Array.isArray(saved) ? new Set(saved.filter((key) => typeof key === "string")) : null;
  } catch {
    return null;
  }
}

function saveOpenDecks(keys: Set<string>) {
  try {
    localStorage.setItem("decksOpen", JSON.stringify([...keys]));
  } catch {
    // they just won't be remembered
  }
}

function drawDeckBoxes() {
  // course (or top folder) → its boxes
  const courses = new Map<string, { name: string; boxes: Map<string, DeckBox> }>();
  for (const place of places.filter((place) => !place.path.includes("/"))) courses.set(place.path, { name: place.name, boxes: new Map() });
  courses.set(LOOSE, { name: "Not in a course", boxes: new Map() });
  let cardTotal = 0;
  let deckTotal = 0;
  // older lectures (from before Pro, or before flashcards) don't have one yet
  const noDeck: LectureSummary[] = [];
  for (const lecture of allLectures) {
    const count = deckSizes.get(lecture.path) ?? 0;
    if (count === 0) {
      noDeck.push(lecture);
      continue;
    }
    cardTotal += count;
    deckTotal++;
    const course = courses.get(lecture.folder?.split("/")[0] ?? LOOSE) ?? courses.get(LOOSE)!;
    const key = lecture.folder ?? "";
    let box = course.boxes.get(key);
    if (!box) {
      box = { key, title: deckBoxTitle(lecture.folder), decks: [], newest: 0 };
      course.boxes.set(key, box);
    }
    box.decks.push({ lecture, count });
    box.newest = Math.max(box.newest, lecture.recorded_at);
  }

  // which are open: what you left open, or at first the newest box in each course
  const finding = deckFind.value.trim().toLowerCase();
  const matches = (lecture: LectureSummary) => !finding || lectureName(lecture).toLowerCase().includes(finding);
  let open = savedOpenDecks();
  if (!open) {
    open = new Set();
    for (const course of courses.values()) {
      const newest = [...course.boxes.values()].sort((a, b) => b.newest - a.newest)[0];
      if (newest) open.add(newest.key);
    }
  }

  deckGroups.replaceChildren();
  const courseNames: [string, string][] = [];
  let found = 0;
  for (const [courseKey, course] of courses) {
    const boxes = [...course.boxes.values()].sort((a, b) => b.newest - a.newest);
    if (boxes.length === 0) continue;
    courseNames.push([courseKey, course.name]);
    const section = document.createElement("section");
    section.className = "deck-group";
    section.dataset.course = courseKey;
    section.append(makeText("h2", "deck-group-name", course.name));
    for (const box of boxes) {
      const decks = box.decks.filter(({ lecture }) => matches(lecture)).sort((a, b) => b.lecture.recorded_at - a.lecture.recorded_at);
      if (decks.length === 0) continue;
      found += decks.length;
      const cards = decks.reduce((sum, deck) => sum + deck.count, 0);
      const detail = `${countOf(decks.length, "deck")} · ${countOf(cards, "card")} · newest ${shortDate(decks[0].lecture)}`;
      // finding a deck opens every box with one in it
      section.append(
        deckBoxElement(box.key, box.title, detail, String(decks.length), Boolean(finding) || open.has(box.key), () => {
          const grid = document.createElement("div");
          grid.className = "deck-grid";
          grid.append(...decks.map(({ lecture, count }) => buildDeck(lecture, count, cardsMaking.get(lecture.path))));
          return grid;
        }),
      );
    }
    if (section.children.length > 1) deckGroups.append(section);
  }

  const waiting = noDeck.filter(matches);
  if (waiting.length > 0) {
    const section = document.createElement("section");
    section.className = "deck-group";
    // made from every course, so it's under All only
    section.dataset.course = "*";
    const making = waiting.filter((lecture) => cardsMaking.has(lecture.path)).length;
    const detail = making > 0 ? `${making} being made now` : waiting.some((lecture) => canMake(lecture.path)) ? "Make a deck from any of them" : "Making decks comes with Lecture Pro";
    // the ones being made show up front, so it's open while that's going on
    section.append(deckBoxElement("*no-deck", "No flashcards yet", detail, String(waiting.length), Boolean(finding) || making > 0 || open.has("*no-deck"), () => noDeckList(waiting)));
    deckGroups.append(section);
  }

  if (finding && found === 0 && waiting.length === 0) deckGroups.append(makeText("p", "deck-none", `No deck's lecture is called anything like “${deckFind.value.trim()}”.`));
  deckBar.hidden = deckTotal + noDeck.length < 8;
  drawDeckFilter(courseNames);
  reviewBanner.hidden = deckTotal === 0;
  if (deckTotal > 0) drawReviewBanner();
  decksSummary.textContent =
    deckTotal === 0
      ? proOn()
        ? "Lecture makes a deck from each lecture a few minutes after it's transcribed. They'll show up here."
        : "Lecture Pro makes a deck from each lecture. They'll show up here."
      : `${cardTotal} ${cardTotal === 1 ? "card" : "cards"} in ${deckTotal} ${deckTotal === 1 ? "deck" : "decks"}, made from your lectures.`;
}

// a box that opens and closes, the same look as Focus topics. what's inside is only made when
// it's open
function deckBoxElement(key: string, title: string, detail: string, count: string, open: boolean, body: () => HTMLElement) {
  const box = document.createElement("section");
  box.className = "topic-group deck-box";
  box.classList.toggle("open", open);
  const bodyId = `deck-box-${++deckBoxCount}`;
  const head = document.createElement("button");
  head.type = "button";
  head.className = "topic-group-head";
  head.dataset.group = key;
  head.setAttribute("aria-expanded", String(open));
  head.setAttribute("aria-controls", bodyId);
  const words = document.createElement("span");
  words.className = "topic-group-words";
  words.append(makeText("span", "topic-group-title", title), makeText("span", "topic-group-detail", detail));
  head.append(makeText("span", "topic-group-arrow", ""), words, makeText("span", "topic-group-count", count));
  head.addEventListener("click", () => {
    // while finding, boxes open and close just for now
    if (!deckFind.value.trim()) {
      const keys = savedOpenDecks() ?? new Set(openDeckBoxes());
      if (open) keys.delete(key);
      else keys.add(key);
      saveOpenDecks(keys);
    }
    // keep this box where it is on screen while the others redraw
    const top = head.getBoundingClientRect().top;
    if (deckFind.value.trim()) {
      box.classList.toggle("open", !open);
      head.setAttribute("aria-expanded", String(!open));
      if (open) box.querySelector(".topic-group-body")?.remove();
      else box.append(boxBody());
      open = !open;
      return;
    }
    drawDeckBoxes();
    const again = [...deckGroups.querySelectorAll<HTMLElement>(".topic-group-head")].find((other) => other.dataset.group === key);
    if (again) {
      const app = again.closest<HTMLElement>(".app");
      if (app) app.scrollTop += again.getBoundingClientRect().top - top;
      again.focus({ preventScroll: true });
    }
  });
  const boxBody = () => {
    const inside = document.createElement("div");
    inside.className = "topic-group-body";
    inside.id = bodyId;
    inside.append(body());
    return inside;
  };
  box.append(head);
  if (open) box.append(boxBody());
  return box;
}

function openDeckBoxes() {
  return [...deckGroups.querySelectorAll<HTMLElement>(".topic-group-head[aria-expanded='true']")].map((head) => head.dataset.group ?? "");
}

// the boxes on show. with a course picked the other courses' boxes are still on the page, hidden
function shownDeckHeads() {
  return [...deckGroups.querySelectorAll<HTMLElement>(".deck-group:not([hidden]) .topic-group-head")];
}

function showDeckAll() {
  const heads = shownDeckHeads();
  deckAll.textContent = heads.some((head) => head.getAttribute("aria-expanded") === "false") ? "Open all" : "Close all";
  deckAll.hidden = Boolean(deckFind.value.trim()) || heads.length < 2;
}

deckAll.addEventListener("click", () => {
  const opening = deckAll.textContent === "Open all";
  const keys = new Set(openDeckBoxes());
  for (const head of shownDeckHeads()) {
    if (opening) keys.add(head.dataset.group ?? "");
    else keys.delete(head.dataset.group ?? "");
  }
  saveOpenDecks(keys);
  drawDeckBoxes();
});

deckFind.addEventListener("input", () => drawDeckBoxes());

// the lectures without a deck, each with Make flashcards (or how it's going)
function noDeckList(lectures: LectureSummary[]) {
  const list = document.createElement("ul");
  list.className = "no-deck-list";
  // the ones being made first, then newest
  const sorted = [...lectures].sort((a, b) => Number(cardsMaking.has(b.path)) - Number(cardsMaking.has(a.path)) || b.recorded_at - a.recorded_at);
  for (const lecture of sorted) {
    const item = document.createElement("li");
    item.className = "no-deck";
    const words = document.createElement("span");
    words.className = "no-deck-words";
    const when = document.createElement("span");
    when.className = "deck-details";
    const making = cardsMaking.get(lecture.path);
    words.append(makeText("span", "deck-name", lectureName(lecture)), when);
    if (making !== undefined) {
      when.classList.add("making");
      when.textContent = typeof making === "number" && making > 0 ? readingThen(making, "Making flashcards…") : "Making flashcards…";
      item.append(words, cancelButton(() => cancelJob("cards", lecture.path)));
    } else if (!canMake(lecture.path)) {
      when.textContent = shortDate(lecture);
      const free = (proStatus?.free_left ?? 0) > 0 && lecture.duration_ms > FREE_LONG_ENOUGH_MS;
      item.append(words, free ? makeButton("Try Pro on it", "export-button", () => tryPro(lecture.path)) : makeButton("See the plans", "export-button", () => openPro()));
    } else {
      when.textContent = cardsTrouble.get(lecture.path) ?? shortDate(lecture);
      const make = makeButton("Make flashcards", "export-button", async () => {
        make.disabled = true;
        await askForFlashcards(lecture.path);
        drawDecks();
      });
      item.append(words, make);
    }
    list.append(item);
  }
  return list;
}

// a deck looks like a little stack of cards: two edges peeking out over the top one
function buildDeck(lecture: LectureSummary, count: number, making: number | string | undefined) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "deck";
  const face = document.createElement("span");
  face.className = "deck-face";
  const name = makeText("span", "deck-name", lectureName(lecture));
  const details = document.createElement("span");
  details.className = "deck-details";
  details.title = formatDate(lecture.recorded_at);
  details.append(shortDate(lecture));
  if (count > 0) {
    details.append(makeText("span", "deck-count", `${count} ${count === 1 ? "card" : "cards"}`));
  } else {
    const words = typeof making === "number" && making > 0 ? readingThen(making, "Making flashcards…") : "Making flashcards…";
    details.append(makeText("span", "deck-count making", words));
  }
  face.append(name, details);
  button.append(makeText("span", "deck-edge back", ""), makeText("span", "deck-edge", ""), face);
  button.addEventListener("click", () => studyDeck(lecture));
  return button;
}

// All, or one course's decks. stays on your pick while you're on the page
const deckFilter = document.querySelector<HTMLElement>("#deck-filter")!;
const reviewBanner = document.querySelector<HTMLButtonElement>("#review-banner")!;
let deckCourse = "";
// the pick for lectures that aren't in a course. it used to be "", the same as All, so its chip
// lit up along with All and showed everything (Dec 22). a folder can't have a / in its name, so
// this is never a real one (LOOSE in pro.rs)
const LOOSE = "/loose";

reviewBanner.addEventListener("click", () => startReview(reviewBanner.dataset.more === "true"));

function drawDeckFilter(courses: [string, string][]) {
  // the course you picked may not have any decks anymore
  if (deckCourse && !courses.some(([key]) => key === deckCourse)) deckCourse = "";
  deckFilter.hidden = courses.length < 2;
  const chip = (key: string, label: string) => {
    const button = makeButton(label, "deck-chip", () => {
      deckCourse = key;
      drawDeckFilter(courses);
      // Review follows the course you picked
      drawReviewBanner();
    });
    button.setAttribute("aria-pressed", String(deckCourse === key));
    return button;
  };
  deckFilter.replaceChildren(chip("", "All"), ...courses.map(([key, name]) => chip(key, name)));
  for (const section of deckGroups.querySelectorAll<HTMLElement>(".deck-group")) {
    section.hidden = deckCourse !== "" && section.dataset.course !== deckCourse;
  }
  showDeckAll();
}

async function studyDeck(lecture: LectureSummary) {
  studying = true;
  reviewing = false;
  reviewSection.hidden = true;
  studyMode = "flip";
  matchGame = null;
  stopMatchClock();
  studyTitle.textContent = lectureName(lecture);
  cardsBody.replaceChildren();
  deckList.hidden = true;
  lectureCards.hidden = false;
  // the deck's times play this lecture, so it opens behind the scenes
  if (currentPath !== lecture.path) await openLecture(lecture.path);
  if (!studying || currentPath !== lecture.path) return;
  await loadFlashcards(lecture.path);
  cardsBody.querySelector<HTMLElement>(".flashcard")?.focus();
}

studyBack.addEventListener("click", () => {
  studying = false;
  drawDecks();
});

// --- Review (Pro): today's cards from every deck (or the course picked above them), never
// more than the day's limit (15 unless you pick another in Settings). right ones come back
// later each time, missed ones the next day and once more at the end of this round, and a few
// new cards join a day. two weeks before an exam, its cards go first. Pro keeps the schedule
// (review.rs) ---

type ReviewCard = { path: string; front: string; back: string; at: number | null; mine: boolean; new: boolean; missed: boolean; checked?: Checked | null };
type ExamSoon = { name: string; days_left: number; cards: number; unseen: number };
type ReviewSet = { cards: ReviewCard[]; due: number; new: number; next: number | null; waiting: number; done: number; exam: ExamSoon | null };

// cards a day, from Settings
const REVIEW_LIMITS = [10, 15, 25, 40];
function reviewLimit() {
  let saved = 0;
  try {
    saved = Number(localStorage.getItem("reviewLimit"));
  } catch {
    // no saved choice: the usual 15
  }
  return REVIEW_LIMITS.includes(saved) ? saved : 15;
}

// Settings: Review, cards a day. about 20 seconds a card
const reviewLimitChips = document.querySelector<HTMLElement>("#review-limit")!;
function drawReviewLimit() {
  reviewLimitChips.replaceChildren(
    ...REVIEW_LIMITS.map((count) => {
      const chip = makeButton(String(count), "deck-chip", () => {
        try {
          localStorage.setItem("reviewLimit", String(count));
        } catch {
          // it still works for now, just isn't kept
        }
        reviewBannerCache = null;
        drawReviewLimit();
      });
      chip.setAttribute("aria-pressed", String(count === reviewLimit()));
      chip.title = `About ${Math.max(1, Math.round((count * 20) / 60))} minutes a day`;
      return chip;
    }),
  );
}
drawReviewLimit();
type ReviewRun = {
  cards: ReviewCard[];
  at: number;
  showingBack: boolean;
  right: number;
  missed: number;
  // missed this round: they come back once more at the end, and count once
  again: Set<string>;
  title: string;
  // waiting on Pro to save a grade
  grading: boolean;
};

const reviewSection = document.querySelector<HTMLElement>("#review")!;
const reviewBody = document.querySelector<HTMLElement>("#review-body")!;
const reviewPosition = document.querySelector<HTMLElement>("#review-position")!;
const reviewTitle = document.querySelector<HTMLElement>("#review-title")!;
let reviewing = false;
let reviewRun: ReviewRun | null = null;
let reviewBanners = 0;

// your day, in your time zone, as seconds since 1970. a day isn't always 24 hours (the clocks
// change twice a year), so the end is the next midnight
function reviewDay() {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  return { today: Math.floor(start.getTime() / 1000), until: Math.floor(end.getTime() / 1000) - 1 };
}

// another round after today's is only what's left, so with 10 waiting it says "Do 10 more"
function moreRound(set: ReviewSet) {
  return Math.min(reviewLimit(), set.waiting);
}

// more: you finished today's and asked for more, so the limit goes up by one more round
function loadReview(course: string, more = 0) {
  const now = new Date();
  const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  return invoke<ReviewSet>("plugin:lecture-pro|review_cards", { course: course || null, ...reviewDay(), date, limit: reviewLimit() + more });
}

// "Test 4 is tomorrow", "Test 4 is in 9 days"
function examLine(exam: ExamSoon) {
  const when = exam.days_left === 0 ? "is today" : exam.days_left === 1 ? "is tomorrow" : `is in ${exam.days_left} days`;
  const left = exam.unseen > 0 ? `, ${exam.unseen} of its ${countOf(exam.cards, "card")} not seen yet` : "";
  return `${exam.name} ${when}: its cards come first${left}`;
}

// "tomorrow", "in 3 days", or a date
function comesBack(secs: number) {
  const day = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const days = Math.round((day(new Date(secs * 1000)) - day(new Date())) / 86_400_000);
  if (days <= 0) return "later today";
  if (days === 1) return "tomorrow";
  if (days < 7) return `in ${days} days`;
  return `on ${new Date(secs * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric" })}`;
}

// the banner's last answer, reused for a few seconds: opening and closing boxes redraws the
// page, and each answer walks every deck in the library
let reviewBannerCache: { course: string; at: number; set: ReviewSet | null } | null = null;

async function drawReviewBanner() {
  const drawing = ++reviewBanners;
  let set: ReviewSet | null = null;
  const cached = reviewBannerCache;
  if (cached && cached.course === deckCourse && Date.now() - cached.at < 5000) {
    set = cached.set;
  } else {
    try {
      set = await loadReview(deckCourse);
    } catch {
      // no schedule to show, the banner stays out of the way
    }
    reviewBannerCache = { course: deckCourse, at: Date.now(), set };
  }
  if (drawing !== reviewBanners) return;
  const title = reviewBanner.querySelector("strong")!;
  const detail = reviewBanner.querySelector(".review-words span")!;
  const go = reviewBanner.querySelector<HTMLElement>(".review-go")!;
  if (!set) {
    reviewBanner.hidden = true;
    return;
  }
  const today = set.cards.length;
  // done for today with more waiting: the banner offers another round
  const more = today === 0 && set.waiting > 0;
  reviewBanner.disabled = today === 0 && !more;
  reviewBanner.dataset.more = String(more);
  go.hidden = today === 0 && !more;
  go.textContent = more ? `Do ${moreRound(set)} more` : "Review";
  if (today === 0) {
    title.textContent = set.done > 0 ? "Done for today" : "All caught up";
    if (more) detail.textContent = `${set.waiting} more can wait for the next days, or do some now`;
    else detail.textContent = set.next ? `The next card comes back ${comesBack(set.next)}` : "Cards you miss come back sooner";
    if (set.exam) detail.textContent = `${detail.textContent}. ${examLine(set.exam)}`;
    return;
  }
  title.textContent = set.due > 0 ? "Review what's due" : "Start reviewing";
  // about 20 seconds a card
  const minutes = Math.max(1, Math.round((today * 20) / 60));
  const words = [`${countOf(today, "card")} today, about ${minutes} min`];
  if (set.exam) words.push(examLine(set.exam));
  else if (set.waiting > 0) words.push(`${set.waiting} more ${set.waiting === 1 ? "waits" : "wait"} for the next days`);
  detail.textContent = words.join(". ");
}

// more: another round after today's, one more limit's worth
async function startReview(more = false) {
  if (!proNames) return;
  let set: ReviewSet;
  try {
    const first = await loadReview(deckCourse);
    // the limit raised by what you've done today: room for one more round
    set = more && first.cards.length === 0 ? await loadReview(deckCourse, first.done) : first;
    // just as many as the button said. brand new cards come last, they can wait for tomorrow
    if (set !== first && first.waiting > 0) set = { ...set, cards: set.cards.slice(0, moreRound(first)) };
  } catch (error) {
    showToast(String(error), 5000);
    return;
  }
  if (set.cards.length === 0) {
    drawReviewBanner();
    return;
  }
  const course = deckCourse ? places.find((place) => place.path === deckCourse)?.name : "";
  reviewRun = { cards: set.cards, at: 0, showingBack: false, right: 0, missed: 0, again: new Set(), title: course ? `Review: ${course}` : "Review", grading: false };
  reviewing = true;
  studying = false;
  reviewBody.replaceChildren();
  drawDecks();
  reviewBody.querySelector<HTMLElement>(".flashcard")?.focus();
}

function endReview() {
  reviewBannerCache = null;
  reviewing = false;
  reviewRun = null;
  reviewBody.replaceChildren();
  reviewPosition.textContent = "";
  drawDecks();
}

document.querySelector("#review-back")!.addEventListener("click", endReview);

function drawReview() {
  const run = reviewRun;
  reviewBody.replaceChildren();
  if (!run) return;
  reviewTitle.textContent = run.title;
  if (run.at >= run.cards.length) return drawReviewDone(run);
  const card = run.cards[run.at];
  reviewPosition.replaceChildren(makeText("strong", "", String(run.at + 1)), ` of ${run.cards.length}`);

  const flashcard = document.createElement("button");
  flashcard.type = "button";
  flashcard.className = "flashcard";
  const side = (which: "front" | "back") => {
    const face = document.createElement("div");
    face.className = `flashcard-face ${which}`;
    let label = "Answer";
    if (which === "front") label = card.missed ? "You missed this last time" : card.new ? "New card" : card.mine ? "Your card" : "Question";
    const text = document.createElement("div");
    text.className = "flashcard-text";
    text.append(...cardText(which === "front" ? card.front : card.back, card.path));
    face.append(makeText("span", "flashcard-side", label), text, makeText("span", "flashcard-hint", "Click or press Space to flip"));
    return face;
  };
  flashcard.append(side("front"), side("back"));
  const turn = (back: boolean) => {
    run.showingBack = back;
    flashcard.classList.toggle("flipped", back);
    flashcard.setAttribute("aria-label", back ? `Answer: ${card.back}` : `Question: ${card.front}. Click to see the answer`);
    drawReviewButtons(run, controls, hear);
    checkedLine.hidden = !back;
  };
  flashcard.addEventListener("click", () => turn(!run.showingBack));

  const stage = document.createElement("div");
  stage.className = "flashcard-stage";
  stage.append(flashcard);
  const from = makeText("p", "review-from", `From ${lectureTitleOf(card.path)}`);
  const controls = document.createElement("div");
  controls.className = "flashcard-controls";
  const hear = card.at !== null ? hearItButton({ path: card.path, at: card.at }) : null;
  const checkedLine = checkLine({ kind: "card", path: card.path, card });
  reviewBody.append(studyProgress(run.cards.length, run.at), stage, from, controls, checkedLine);
  turn(run.showingBack);

  // the answer gets the ⚠ if a number on it wasn't said (not a checked one, see drawCards)
  if (verified(card.checked)) return;
  notSaid(card.path, [{ text: card.back, at: card.at }]).then(([numbers]) => {
    if (!numbers || numbers.length === 0 || reviewRun !== run || run.cards[run.at] !== card) return;
    flashcard.querySelector(".flashcard-face.back .flashcard-text")?.append(numberWarning(numbers));
  });
}

// before the answer: Show answer. after: Missed it or Got it, and the time to hear it
function drawReviewButtons(run: ReviewRun, controls: HTMLElement, hear: HTMLButtonElement | null) {
  if (!run.showingBack) {
    fillControls(controls, [makeButton("Show answer", "study-button primary", () => reviewBody.querySelector<HTMLElement>(".flashcard")?.click())]);
    return;
  }
  const missed = makeButton("Missed it", "study-button", () => gradeReview(false));
  const got = makeButton("Got it", "study-button primary", () => gradeReview(true));
  missed.title = "Press 1 or ←";
  got.title = "Press 2 or →";
  fillControls(controls, [missed, got], hear);
}

// buttons that stay put: the main ones in the middle, Hear it at… on the right and a short
// note on the left, so neither pushes them over when it comes and goes. when it's narrow they
// stack instead (.control-grid)
function fillControls(row: HTMLElement, middle: Node[], right: Node | null = null, left: Node | null = null) {
  row.classList.add("control-row");
  const box = (name: string, inside: Node[]) => {
    const part = document.createElement("div");
    part.className = name;
    part.append(...inside);
    return part;
  };
  const grid = box("control-grid", [box("control-left", left ? [left] : []), box("control-middle", middle), box("control-right", right ? [right] : [])]);
  row.replaceChildren(grid);
}

async function gradeReview(right: boolean) {
  const run = reviewRun;
  // a quick double press grades it once
  if (!run || !run.showingBack || run.at >= run.cards.length || run.grading) return;
  run.grading = true;
  const card = run.cards[run.at];
  const key = `${card.path}|${card.front}`;
  // the second time round a missed card only says when it's back, it's already scheduled
  if (!run.again.has(key)) {
    if (right) run.right++;
    else run.missed++;
    try {
      await invoke("plugin:lecture-pro|review_answer", { path: card.path, front: card.front, right });
    } catch (error) {
      showToast(String(error), 5000);
    }
    if (reviewRun !== run) return;
    // missed: once more at the end of this round. a second miss doesn't add it again, it's
    // back tomorrow anyway
    if (!right) {
      run.again.add(key);
      run.cards.push({ ...card, missed: true, new: false });
    }
  }
  run.grading = false;
  run.at++;
  run.showingBack = false;
  drawReview();
  reviewBody.querySelector<HTMLElement>(".flashcard")?.focus();
}

function drawReviewDone(run: ReviewRun) {
  reviewPosition.textContent = "";
  const done = document.createElement("div");
  done.className = "test-tab review-done";
  const counted = run.right + run.missed;
  done.append(
    makeText("h3", "test-tab-title", "Done for today"),
    makeText(
      "p",
      "test-tab-words",
      run.missed === 0
        ? `You got all ${countOf(counted, "card")}. They come back later, a little further apart each time.`
        : `You got ${run.right} of ${counted}. The ${run.missed === 1 ? "one" : run.missed} you missed ${run.missed === 1 ? "comes" : "come"} back tomorrow.`,
    ),
  );
  const buttons = document.createElement("div");
  buttons.className = "test-tab-buttons";
  buttons.append(makeButton("Back to decks", "study-button primary", endReview));
  done.append(buttons);
  reviewBody.append(done);
  // more waiting past today's limit: they'll come over the next days, or now if you want
  loadReview(deckCourse)
    .then((left) => {
      if (reviewRun !== run || left.cards.length > 0 || left.waiting === 0) return;
      buttons.prepend(makeButton(`Do ${moreRound(left)} more`, "study-button", () => startReview(true)));
      done.querySelector(".test-tab-words")?.append(` ${left.waiting} more can wait for the next days.`);
    })
    .catch(() => {});
}

// while you're studying: space flips, left and right go through the deck. it works wherever
// you last clicked on the page, the ‹ › buttons included (space would press them again
// otherwise). typing in a box and other buttons, like All decks, are left alone
// reviewing: space flips, then 1 or ← for Missed it, 2 or → for Got it
document.addEventListener("keydown", (event) => {
  if (page !== "cards" || !reviewing || !reviewRun || event.metaKey || event.ctrlKey || event.altKey) return;
  const target = event.target as HTMLElement;
  if (target.closest("input, textarea, select, dialog")) return;
  if (target.closest("button") && !reviewBody.contains(target)) return;
  const flashcard = reviewBody.querySelector<HTMLButtonElement>(".flashcard");
  if (!flashcard) return;
  if (event.code === "Space") {
    event.preventDefault();
    if (!event.repeat) flashcard.click();
  } else if (reviewRun.showingBack && !event.repeat && (event.key === "1" || event.key === "ArrowLeft")) {
    event.preventDefault();
    gradeReview(false);
  } else if (reviewRun.showingBack && !event.repeat && (event.key === "2" || event.key === "ArrowRight")) {
    event.preventDefault();
    gradeReview(true);
  }
});

document.addEventListener("keydown", (event) => {
  if (page !== "cards" || !studying || event.metaKey || event.ctrlKey || event.altKey || document.querySelector("dialog[open]")) return;
  const flashcard = cardsBody.querySelector<HTMLButtonElement>(".flashcard");
  if (!flashcard) return;
  const target = event.target as HTMLElement;
  if (target.closest("input, textarea, select")) return;
  if (target.closest("button") && !cardsBody.contains(target)) return;
  if (event.code === "Space") {
    event.preventDefault();
    if (!event.repeat) flashcard.click();
  } else if (event.key === "ArrowRight") {
    event.preventDefault();
    goToCard(cardNumber + 1);
  } else if (event.key === "ArrowLeft") {
    event.preventDefault();
    goToCard(cardNumber - 1);
  }
});

listen<[string, number]>("cards-progress", (event) => {
  if (!proNames) return;
  const [path, progress] = event.payload;
  if (cancelling.has(jobKey("cards", path))) return;
  cardsMaking.set(path, progress);
  if (path === currentPath) drawCards();
  if (page === "cards" && !studying) drawDecks();
});

listen<[string, string]>("cards-waiting", (event) => {
  if (!proNames) return;
  const [path, why] = event.payload;
  if (cancelling.has(jobKey("cards", path))) return;
  cardsMaking.set(path, why);
  if (path === currentPath) drawCards();
  if (page === "cards" && !studying) drawDecks();
});

listen<string>("cards-ready", (event) => {
  if (!proNames) return;
  const path = event.payload;
  checkTooLong(path);
  cancelling.delete(jobKey("cards", path));
  cardsMaking.delete(path);
  if (path === currentPath) loadFlashcards(path);
  if (page === "cards" && !studying) drawDecks();
});

listen<[string, string]>("cards-stopped", (event) => {
  if (!proNames) return;
  const [path, why] = event.payload;
  cardsMaking.delete(path);
  cancelling.delete(jobKey("cards", path));
  // no reason means you cancelled it
  if (why) cardsTrouble.set(path, why);
  if (path === currentPath) drawCards();
  if (page === "cards" && !studying) drawDecks();
});

// --- organizing the list: courses, folders, names, moving and deleting ---
// both are real folders in Documents/Lecture, so Finder shows the same thing.
// courses sit at the top and can have folders inside them, one level deep

let editing = false;
let places: Place[] = [];
let allLectures: LectureSummary[] = [];
const closedFolders = new Set<string>(loadClosedFolders());

function loadClosedFolders(): string[] {
  try {
    return JSON.parse(localStorage.getItem("closedFolders") ?? "[]");
  } catch {
    return [];
  }
}

function saveClosedFolders() {
  try {
    localStorage.setItem("closedFolders", JSON.stringify([...closedFolders]));
  } catch {
    // forgetting which folders were closed isn't a problem
  }
}

// "Calculus 2 › Homework" for menus
function placeLabel(path: string) {
  return path.split("/").join(" › ");
}

// courses and folders go three deep at most: a course, its units, their sections (same as rust)
const MOST_FOLDERS = 3;
const TOO_DEEP = "Folders go three deep at most, like Calculus 2 › Unit 6 › 6.1";

function parentOf(path: string): string | null {
  const cut = path.lastIndexOf("/");
  return cut < 0 ? null : path.slice(0, cut);
}

function depthOf(path: string) {
  return path.split("/").length;
}

// the courses and folders right inside this one, not the ones inside those (null is the top)
function foldersIn(path: string | null): Place[] {
  return places.filter((place) => parentOf(place.path) === path);
}

// how many levels of folders are inside it: 0 for none, 1 for Unit 6 with 6.1 in it
function levelsInside(path: string) {
  const below = places.filter((place) => place.path.startsWith(`${path}/`)).map((place) => depthOf(place.path));
  return below.length === 0 ? 0 : Math.max(...below) - depthOf(path);
}

// whether a lecture's file is in this course or folder, or in a folder inside it
function lectureIsIn(lecturePath: string, place: string) {
  const at = placeOfLecture(lecturePath);
  return at === place || (at?.startsWith(`${place}/`) ?? false);
}

// what a lecture is called until you name it (Lecture Pro can suggest one, see suggested names)
const UNTITLED = "Untitled lecture";

function lectureName(lecture: LectureSummary) {
  return lecture.title || UNTITLED;
}

const lectureWhere = document.querySelector<HTMLElement>("#lecture-where")!;
const lectureLength = document.querySelector<HTMLElement>("#lecture-length")!;
const examChip = document.querySelector<HTMLButtonElement>("#exam-chip")!;
const markChip = document.querySelector<HTMLButtonElement>("#mark-chip")!;

// "Calculus 2 › Unit 7 › 7.4" over the title. nothing for a lecture that isn't in a course or folder
function showLectureWhere() {
  const place = currentPath ? placeOfLecture(currentPath) : null;
  lectureWhere.hidden = !place;
  lectureWhere.textContent = place ? placeLabel(place) : "";
}

// "2 about the exam" and "1 mark" under the title
function showLectureChips() {
  const exam = shownExamNotes.length;
  examChip.hidden = exam === 0;
  examChip.textContent = `${exam} about the exam`;
  const marks = markStarts.length;
  markChip.hidden = marks === 0;
  markChip.textContent = marks === 1 ? "1 mark" : `${marks} marks`;
}

// the line tags: "About the exam" and "You marked this", over the words
function tagLines() {
  for (const tags of transcriptList.querySelectorAll(".line-tags")) tags.remove();
  const exam = new Set(shownExamNotes.map((note) => note.first_line));
  lineButtons.forEach((line, index) => {
    const tags: HTMLElement[] = [];
    if (exam.has(index)) tags.push(makeText("span", "line-tag exam", "About the exam"));
    if (line.classList.contains("marked")) tags.push(makeText("span", "line-tag mark", "You marked this"));
    if (tags.length === 0) return;
    const holder = document.createElement("span");
    holder.className = "line-tags";
    holder.append(...tags);
    // in front of the words, not in them, so fixing a word still finds the right one
    line.querySelector(".line-text")?.before(holder);
  });
}

// the exam chip opens the list of what was said about it
examChip.addEventListener("click", () => {
  setExamNotesOpen(true);
  examNotesBox.scrollIntoView({ block: "nearest", behavior: "smooth" });
});

// each click plays the next mark after where you are, then starts over from the first
markChip.addEventListener("click", () => {
  if (markStarts.length === 0) return;
  const nowMs = player.currentTime * 1000;
  const next = [...markStarts].sort((a, b) => a - b).find((start) => start > nowMs + 1000) ?? Math.min(...markStarts);
  player.currentTime = next / 1000;
  player.play().catch(() => {});
  followAgain();
});

player.addEventListener("loadedmetadata", () => {
  if (player.duration > 0) lectureLength.textContent = ` · ${formatLength(player.duration * 1000)}`;
});

function showLectureName(title: string | null | undefined) {
  lectureTitle.textContent = title || UNTITLED;
  showTitleSuggestion();
}

// "Dec 14", the year only when it's not this one. lists use this, the full date is on the lecture
// itself. an untitled lecture keeps its time, or three from the same day would look the same
function shortDate(lecture: LectureSummary) {
  const when = new Date(lecture.recorded_at * 1000);
  return when.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    ...(when.getFullYear() !== new Date().getFullYear() ? { year: "numeric" } : {}),
    ...(lecture.title ? {} : { hour: "numeric", minute: "2-digit" }),
  });
}

// "Dec 14 · 47 min · 3 marks"
function lectureDetails(lecture: LectureSummary) {
  let details = shortDate(lecture);
  // nothing yet while it's still being transcribed
  if (lecture.duration_ms > 0) details += ` · ${formatLength(lecture.duration_ms)}`;
  if (lecture.mark_count > 0) {
    details += ` · ${lecture.mark_count} ${lecture.mark_count === 1 ? "mark" : "marks"}`;
  }
  return details;
}

function svgIcon(path: string) {
  return `<svg viewBox="0 0 20 20" aria-hidden="true">${path}</svg>`;
}

const icons = {
  chevron: svgIcon('<path d="M7.5 5 12.5 10l-5 5" />'),
  left: svgIcon('<path d="M12.5 5 7.5 10l5 5" />'),
  right: svgIcon('<path d="M7.5 5 12.5 10l-5 5" />'),
  grip: svgIcon('<circle cx="7.5" cy="5" r="1" /><circle cx="12.5" cy="5" r="1" /><circle cx="7.5" cy="10" r="1" /><circle cx="12.5" cy="10" r="1" /><circle cx="7.5" cy="15" r="1" /><circle cx="12.5" cy="15" r="1" />'),
  pencil: svgIcon('<path d="M12.5 4.5l3 3L8 15H5v-3z" />'),
  folder: svgIcon('<path d="M3 6.5V15h14V7.5H9.5L8 5.5H3z" />'),
  folderOpen: svgIcon('<path d="M3 15V5.5h5l1.5 2H15V9" /><path d="M3 15l2.2-6H18l-2.2 6z" />'),
  course: svgIcon('<path d="M5.5 3.5H15v13H5.5A1.5 1.5 0 0 1 4 15V5a1.5 1.5 0 0 1 1.5-1.5z" /><path d="M4 15a1.5 1.5 0 0 1 1.5-1.5H15" />'),
  courseOpen: svgIcon('<path d="M10 6c-1.5-1.2-3.5-1.5-6-1.5v10c2.5 0 4.5.3 6 1.5 1.5-1.2 3.5-1.5 6-1.5v-10c-2.5 0-4.5.3-6 1.5z" /><path d="M10 6v10" />'),
  words: svgIcon('<path d="M4 5.5h9M4 10h12M4 14.5h7" /><circle cx="15.5" cy="5.5" r="1.5" /><circle cx="13.5" cy="14.5" r="1.5" />'),
  newFolder: svgIcon('<path d="M3 6.5V15h14V7.5H9.5L8 5.5H3z" /><path d="M10 9.5v4M8 11.5h4" />'),
  trash: svgIcon('<path d="M4.5 6h11M8 6V4.5h4V6M6 6l.7 9.5h6.6L14 6" />'),
  spark: svgIcon('<path d="M10 3.5l1.6 4.9 4.9 1.6-4.9 1.6L10 16.5l-1.6-4.9L3.5 10l4.9-1.6z" />'),
  check: svgIcon('<path d="M4.5 10.5l3.5 3.5 7.5-8" />'),
  cross: svgIcon('<path d="M5.5 5.5l9 9M14.5 5.5l-9 9" />'),
  more: svgIcon('<circle cx="5" cy="10" r="1.1" /><circle cx="10" cy="10" r="1.1" /><circle cx="15" cy="10" r="1.1" />'),
};

// --- the open lecture's Suggest a name, Transcribe again and Export live in a ⋯ by its title.
// one that's running stays out as Cancel, so it can always be stopped ---
// Export has its own button next to the ⋯
const lectureActionButtons = [suggestNameButton, retranscribeButton];

function showLectureActions() {
  for (const button of [suggestNameButton, retranscribeButton]) {
    button.classList.toggle("out", !button.hidden && (button.textContent ?? "").startsWith("Cancel"));
  }
}

// the buttons stay where they are (hidden), the menu just presses them
const lectureMore = moreButton("More for this lecture", () => {
  const items: MenuItem[] = lectureActionButtons
    .filter((button) => !button.hidden && !button.classList.contains("out"))
    .map((button) => ({ label: button.textContent ?? "", disabled: button.disabled, run: () => button.click() }));
  const lecture = allLectures.find((other) => other.path === currentPath);
  if (lecture) items.push({ label: "Class date…", run: () => askClassDate(lectureMore, lecture) });
  return items;
});
document.querySelector(".playback-actions")!.append(lectureMore);

// --- a small menu under a ⋯ button, for things you don't need all the time ---
// an item with `ask` needs a second click (it says the question first), so a slip doesn't
// delete anything.
// a heading is just a label over the items after it
// an item with `more` opens a shorter list in its place (with ‹ Back), so a long one like
// every folder in every course doesn't fill the screen
type MenuItem =
  | { label: string; run: () => unknown; ask?: string; disabled?: boolean }
  | { label: string; more: () => MenuItem[] }
  | { heading: string };

let openMenuBox: HTMLElement | null = null;
let menuAnchor: HTMLElement | null = null;

function closeMenu() {
  if (!openMenuBox) return;
  openMenuBox.remove();
  openMenuBox = null;
  menuAnchor?.setAttribute("aria-expanded", "false");
  menuAnchor?.classList.remove("menu-open");
  menuAnchor = null;
  if (redrawWhenMenuCloses) {
    redrawWhenMenuCloses = false;
    refreshLectureList().catch((error) => (statusText.textContent = String(error)));
  }
}

function openMenu(anchor: HTMLElement, items: MenuItem[]) {
  // the same button again closes it
  const same = menuAnchor === anchor;
  closeMenu();
  if (same || items.length === 0) return;

  const box = document.createElement("div");
  box.className = "menu";
  box.setAttribute("role", "menu");

  // the lists you went into, so ‹ Back knows where to go
  const levels: MenuItem[][] = [];
  const fill = (list: MenuItem[]) => {
    box.replaceChildren();
    if (levels.length > 0) {
      const back = menuButton("‹ Back");
      back.classList.add("menu-back");
      back.addEventListener("click", () => fill(levels.pop()!));
      box.append(back);
    }
    for (const entry of list) {
      if ("heading" in entry) {
        const heading = document.createElement("p");
        heading.className = "menu-heading";
        heading.textContent = entry.heading;
        box.append(heading);
        continue;
      }
      if ("more" in entry) {
        const item = menuButton(entry.label);
        item.classList.add("menu-more");
        item.addEventListener("click", () => {
          levels.push(list);
          fill(entry.more());
        });
        box.append(item);
        continue;
      }
      const item = menuButton(entry.label);
      item.disabled = entry.disabled ?? false;
      item.addEventListener("click", () => {
        if (entry.ask && !item.classList.contains("confirming")) {
          item.classList.add("confirming");
          item.textContent = entry.ask;
          return;
        }
        closeMenu();
        Promise.resolve()
          .then(entry.run)
          .catch((error) => (statusText.textContent = String(error)));
      });
      box.append(item);
    }
    // a longer list may not fit where the last one did
    if (box.isConnected) placeMenuBox(anchor, box);
    box.querySelector<HTMLButtonElement>(".menu-item:not(:disabled)")?.focus();
  };
  fill(items);
  showMenuBox(anchor, box);
  box.querySelector<HTMLButtonElement>(".menu-item:not(:disabled)")?.focus();
}

function menuButton(label: string) {
  const item = document.createElement("button");
  item.type = "button";
  item.className = "menu-item";
  item.setAttribute("role", "menuitem");
  item.textContent = label;
  return item;
}

// puts a menu (or the class date box) under its button. it closes like a menu does
function showMenuBox(anchor: HTMLElement, box: HTMLElement) {
  document.body.append(box);
  openMenuBox = box;
  menuAnchor = anchor;
  anchor.setAttribute("aria-expanded", "true");
  anchor.classList.add("menu-open");
  placeMenuBox(anchor, box);
}

function placeMenuBox(anchor: HTMLElement, box: HTMLElement) {
  // under the button, lined up with its right edge, or above it if there's no room below
  const at = anchor.getBoundingClientRect();
  const size = box.getBoundingClientRect();
  const left = Math.max(8, Math.min(at.right - size.width, window.innerWidth - size.width - 8));
  const below = at.bottom + 4 + size.height < window.innerHeight - 8;
  box.style.left = `${left}px`;
  box.style.top = `${below ? at.bottom + 4 : Math.max(8, at.top - 4 - size.height)}px`;
}

// a click anywhere else, Escape, scrolling or leaving the window closes it
document.addEventListener(
  "pointerdown",
  (event) => {
    if (!openMenuBox) return;
    const target = event.target as Node;
    if (openMenuBox.contains(target) || menuAnchor?.contains(target)) return;
    closeMenu();
  },
  true,
);
document.addEventListener("scroll", (event) => {
  if (openMenuBox && !openMenuBox.contains(event.target as Node)) closeMenu();
}, true);
// the Mac's calendar for a date box can take focus from the window, so a box you're typing
// in stays open
window.addEventListener("blur", () => {
  if (openMenuBox?.querySelector("input")) return;
  closeMenu();
});
window.addEventListener("resize", closeMenu);
document.addEventListener("keydown", (event) => {
  if (!openMenuBox) return;
  if (event.key === "Escape") {
    const anchor = menuAnchor;
    closeMenu();
    anchor?.focus();
    event.stopPropagation();
    return;
  }
  // left and right flip slides on the Slides tab, so they stop here too
  if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
    event.preventDefault();
    event.stopPropagation();
    // left goes back a level, right opens the one you're on
    if (event.key === "ArrowLeft") openMenuBox.querySelector<HTMLButtonElement>(".menu-back")?.click();
    else if ((document.activeElement as HTMLElement)?.classList.contains("menu-more")) (document.activeElement as HTMLButtonElement).click();
    return;
  }
  // in the class date box the arrows change the day and month, so they're left alone there
  if ((event.target as HTMLElement).closest("input")) {
    event.stopPropagation();
    return;
  }
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  event.preventDefault();
  event.stopPropagation();
  const choices = [...openMenuBox.querySelectorAll<HTMLButtonElement>(".menu-item:not(:disabled)")];
  const at = choices.indexOf(document.activeElement as HTMLButtonElement);
  const next = event.key === "ArrowDown" ? at + 1 : at - 1;
  choices[(next + choices.length) % choices.length]?.focus();
}, true);

// --- class date: when a lecture's class actually was. an import is dated the day you add it,
// so a video of an October class would sort under December's exam without this ---

function dayString(unixSeconds: number) {
  const when = new Date(unixSeconds * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())}`;
}

function askClassDate(anchor: HTMLElement, lecture: LectureSummary) {
  // its transcript is where the date is kept, and it isn't there yet
  if (busyLectures.has(lecture.path)) {
    statusText.textContent = "It's still transcribing. Set its class date when it's done";
    return;
  }
  closeMenu();
  const box = document.createElement("form");
  box.className = "menu class-date";
  box.noValidate = true;
  const label = document.createElement("label");
  label.className = "menu-heading";
  label.textContent = "When was this class?";
  const input = document.createElement("input");
  input.type = "date";
  input.value = dayString(lecture.recorded_at);
  input.max = todayString();
  label.append(input);
  const save = document.createElement("button");
  save.type = "submit";
  save.className = "menu-item";
  save.textContent = "Save";
  box.append(label, save);

  const done = async () => {
    await refreshLectureList();
    if (currentPath === lecture.path) {
      lectureWhen.textContent = formatDate(whenWasClass(lecture.path));
      loadExamNotes(lecture.path);
    }
    if (openCourseName && !coursePage.hidden) reloadCourse();
  };

  // back to the day it was recorded or added
  if (lecture.class_date_set) {
    const reset = document.createElement("button");
    reset.type = "button";
    reset.className = "menu-item";
    reset.textContent = "Use the day it was added";
    reset.addEventListener("click", async () => {
      closeMenu();
      try {
        await invoke("set_class_date", { path: lecture.path, at: null });
        await done();
      } catch (error) {
        statusText.textContent = String(error);
      }
    });
    box.append(reset);
  }

  box.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!input.value) {
      input.focus();
      return;
    }
    const [year, month, day] = input.value.split("-").map(Number);
    // same time of day as before, just on the class's day
    const before = new Date(lecture.recorded_at * 1000);
    const at = new Date(year, month - 1, day, before.getHours(), before.getMinutes());
    if (input.value > todayString()) {
      label.firstChild!.textContent = "That's in the future";
      return;
    }
    closeMenu();
    try {
      await invoke("set_class_date", { path: lecture.path, at: Math.floor(at.getTime() / 1000) });
      await done();
    } catch (error) {
      statusText.textContent = String(error);
    }
  });

  showMenuBox(anchor, box);
  input.focus();
}

function moreButton(label: string, items: () => MenuItem[]) {
  const button = iconButton(icons.more, label);
  button.classList.add("more-button");
  button.setAttribute("aria-haspopup", "menu");
  button.setAttribute("aria-expanded", "false");
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    openMenu(button, items());
  });
  return button;
}

function iconButton(icon: string, label: string) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "icon-button";
  button.innerHTML = icon;
  button.setAttribute("aria-label", label);
  button.title = label;
  return button;
}

function buildLecture(lecture: LectureSummary) {
  const item = document.createElement("li");
  const button = document.createElement("button");
  const name = document.createElement("span");
  const preview = document.createElement("span");
  const details = document.createElement("span");

  button.type = "button";
  button.className = "lecture-item";
  button.dataset.path = lecture.path;
  name.className = "lecture-date";
  preview.className = "lecture-preview";
  details.className = "lecture-details";

  name.textContent = lectureName(lecture);
  preview.textContent = lecture.preview;
  details.textContent = lectureDetails(lecture);
  details.title = formatDate(lecture.recorded_at);

  button.append(name);
  // the first words are only worth the space when there's no name to tell lectures apart
  // (free, or before a name is picked). a named lecture is two lines shorter in the list
  if (lecture.preview && !lecture.title) button.append(preview);
  button.append(details);
  button.addEventListener("click", () => openFromList(lecture.path));
  item.append(button);
  const suggestion = buildNameSuggestion(lecture.path);
  if (suggestion) item.append(suggestion);
  return item;
}

// in edit mode clicking a lecture still opens it (so you can see what you're about to delete),
// and it can be renamed, dragged, added to a course or folder, and deleted
function buildEditableLecture(lecture: LectureSummary) {
  const name = lectureName(lecture);
  const item = document.createElement("li");
  item.className = "lecture-row";
  item.dataset.path = lecture.path;
  if (lecture.folder) item.dataset.folder = lecture.folder;

  const grip = document.createElement("span");
  grip.className = "drag-handle";
  grip.innerHTML = icons.grip;

  const text = document.createElement("div");
  text.className = "edit-text";
  const title = document.createElement("span");
  title.className = "row-name";
  title.textContent = name;
  const details = document.createElement("span");
  details.className = "lecture-details";
  details.textContent = lectureDetails(lecture);
  details.title = formatDate(lecture.recorded_at);
  text.append(title, details);

  const rename = () => {
    // its name is saved with the transcript, which isn't there yet (and an import names it
    // after the file when it's done)
    if (busyLectures.has(lecture.path)) {
      statusText.textContent = "It's still transcribing. Name it when it's done";
      return;
    }
    editInPlace(title, lecture.title ?? "", "Name this lecture", async (newTitle) => {
      await invoke("rename_lecture", { path: lecture.path, title: newTitle });
      if (currentPath === lecture.path) showLectureName(newTitle);
      // you named it yourself, so a suggestion would only be in the way
      await forgetNameSuggestion(lecture.path);
    });
  };

  const remove = async () => {
    if (busyLectures.has(lecture.path)) {
      statusText.textContent = "It's still transcribing. Cancel that first, or delete it when it's done";
      return;
    }
    await invoke("delete_lecture", { path: lecture.path });
    if (currentPath === lecture.path) forgetOpenLecture();
    statusText.textContent = "Moved to the Trash. You can put it back from the Trash in Finder";
    await refreshLectureList();
  };

  // where a lecture can go: one level at a time, so a course with lots of units doesn't fill the
// menu. a course or folder with folders in it opens its own list ("Unit 6 itself", 6.1, 6.2...).
// where it already is has a ✓ and can't be picked
function moveChoices(lecture: LectureSummary, inside?: Place): MenuItem[] {
  const here = (path: string | null) => (lecture.folder ?? null) === path;
  const choice = (label: string, path: string | null): MenuItem => ({
    label: here(path) ? `✓ ${label}` : label,
    disabled: here(path),
    run: () => moveLecture(lecture.path, path),
  });
  const items: MenuItem[] = [inside ? choice(`${inside.name} itself`, inside.path) : choice("No course or folder", null)];
  for (const place of foldersIn(inside?.path ?? null)) {
    const hasFolders = foldersIn(place.path).length > 0;
    items.push(hasFolders ? { label: place.name, more: () => moveChoices(lecture, place) } : choice(place.name, place.path));
  }
  return items;
}

// everything you can do to it, in one ⋯ so the name has room
  const more = moreButton(`More for ${name}`, () => {
    const items: MenuItem[] = [{ label: "Rename", run: rename }, { label: "Class date…", run: () => askClassDate(more, lecture) }];
    if (proNames && (canMake(lecture.path) || namingNow.has(lecture.path))) {
      const working = namingNow.has(lecture.path);
      items.push({
        label: working ? "Stop suggesting a name" : "Suggest a name",
        run: () => (working ? cancelJob("name", lecture.path) : askForSuggestedName(lecture.path)),
      });
    }
    if (places.length > 0) items.push({ label: "Move to", more: () => moveChoices(lecture) });
    items.push({ label: "Delete", ask: "Delete? Click again", run: remove });
    return items;
  });

  item.addEventListener("pointerdown", (event) => startPress(event, item));
  item.addEventListener("click", (event) => {
    if ((event.target as HTMLElement).closest("button, select, input")) return;
    openFromList(lecture.path);
  });

  const actions = document.createElement("div");
  actions.className = "row-actions";
  actions.append(more);
  if (proNames) {
    const suggestion = buildNameSuggestion(lecture.path);
    if (suggestion) text.append(suggestion);
  }
  item.append(grip, text, actions);
  return item;
}

// a course or folder, with the folders right inside it (each with its own) and its lectures
function buildPlace(place: Place, lectures: LectureSummary[]) {
  const inside = foldersIn(place.path);
  const own = lectures.filter((lecture) => lecture.folder === place.path);
  const total = own.length + lectures.filter((lecture) => lecture.folder?.startsWith(`${place.path}/`)).length;

  const item = document.createElement("li");
  item.className = place.course ? "folder course" : "folder";
  item.dataset.folder = place.path;
  const open = !closedFolders.has(place.path);

  const header = document.createElement("div");
  header.className = "folder-header";

  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "folder-toggle";
  toggle.setAttribute("aria-expanded", String(open));
  const chevron = document.createElement("span");
  chevron.className = "chevron";
  chevron.innerHTML = icons.chevron;
  const kind = document.createElement("span");
  kind.className = "place-icon";
  if (place.course) kind.innerHTML = open ? icons.courseOpen : icons.course;
  else kind.innerHTML = open ? icons.folderOpen : icons.folder;
  const name = document.createElement("span");
  name.className = "folder-name";
  name.textContent = place.name;
  const count = document.createElement("span");
  count.className = "folder-count";
  count.textContent = String(total);
  toggle.append(chevron, kind, name, count);
  toggle.addEventListener("click", () => {
    if (closedFolders.has(place.path)) closedFolders.delete(place.path);
    else closedFolders.add(place.path);
    saveClosedFolders();
    refreshLectureList();
  });
  const actions = document.createElement("div");
  actions.className = "row-actions";
  header.append(toggle, actions);

  // in Edit, word fixes go in the ⋯ with everything else
  if (place.course && !editing) {
    const words = iconButton(icons.words, `${place.name} word fixes`);
    words.classList.add("course-button");
    words.addEventListener("click", () => openCourse(place.path));
    actions.append(words);
  }

  const list = document.createElement("ul");
  list.className = "folder-lectures";

  // in Edit, a plain folder can be dragged into a course or folder (courses stay at the top)
  if (editing && !place.course) {
    header.classList.add("draggable");
    header.addEventListener("pointerdown", (event) => startFolderPress(event, header, place));
  }

  if (editing) {
    // a folder inside, as long as it stays three deep
    const addFolder = () => {
      closedFolders.delete(place.path);
      list.hidden = false;
      askForName(list, "Folder name", (newName) =>
        invoke("create_place", { name: newName, parent: place.path, course: false }),
      );
    };

    // a course can go back to being a plain folder (its lectures stay)
    const makeFolder = async () => {
      await invoke("make_folder", { folder: place.path });
      if (openCourseName === place.path && !coursePage.hidden) closeCourse();
      await refreshLectureList();
    };

    // a plain folder at the top can become a course
    const makeCourse = async () => {
      await invoke("make_course", { folder: place.path });
      await refreshLectureList();
    };

    const rename = () => {
      const busy = whyPlaceIsBusy(place.path);
      if (busy) {
        statusText.textContent = busy;
        return;
      }
      // the box takes the place of the whole open/close button: inside it, clicking the box
      // to move the cursor closed the folder (Dec 5)
      editInPlace(toggle, place.name, place.course ? "Course name" : "Folder name", async (newName) => {
        if (!newName) return;
        const renamed = await invoke<string>("rename_place", { path: place.path, newName });
        renamePlaceInMemory(place.path, renamed);
        // the open lecture's path has the name in it
        if (currentPath && lectureIsIn(currentPath, place.path)) {
          await openLecture(currentPath.replace(`/${place.path}/`, `/${renamed}/`));
        }
      });
    };

    const remove = async () => {
      const busy = whyPlaceIsBusy(place.path);
      if (busy) {
        statusText.textContent = busy;
        return;
      }
      await invoke("delete_place", { path: place.path });
      followPlace(place.path, parentOf(place.path), true);
      closedFolders.delete(place.path);
      saveClosedFolders();
      // its lectures moved up a level, so the open one's path changed
      if (currentPath && lectureIsIn(currentPath, place.path)) forgetOpenLecture();
      await refreshLectureList();
    };

    const atTheTop = !place.path.includes("/");
    actions.append(
      moreButton(`More for ${place.name}`, () => {
        const items: MenuItem[] = [];
        if (place.course) items.push({ label: "Word fixes and exams", run: () => openCourse(place.path) });
        items.push({ label: "Rename", run: rename });
        if (depthOf(place.path) < MOST_FOLDERS) items.push({ label: "New folder inside", run: addFolder });
        if (place.course) items.push({ label: "Make it a folder", ask: "Make it a folder? Click again", run: makeFolder });
        if (!place.course && atTheTop) items.push({ label: "Make it a course", run: makeCourse });
        items.push({ label: "Remove", ask: total > 0 ? "Remove? Lectures stay. Click again" : "Remove? Click again", run: remove });
        return items;
      }),
    );
  }

  list.hidden = !open;
  for (const inner of inside) list.append(buildPlace(inner, lectures));
  for (const lecture of own) list.append(editing ? buildEditableLecture(lecture) : buildLecture(lecture));
  // an open folder with nothing in it says so, instead of a gap that could be still loading.
  // a drop on it still lands in this folder (it's inside it)
  if (own.length === 0 && inside.length === 0) {
    const empty = document.createElement("li");
    empty.className = "folder-empty";
    empty.textContent = editing ? "Empty. Drag a lecture here" : "No lectures yet";
    list.append(empty);
  }

  item.append(header, list);
  return item;
}

// a folder holding a lecture that's still transcribing (or being recorded into) can't be
// renamed, moved or removed yet: the transcript is saved next to the sound when it's done,
// and the sound would have moved out from under it
function whyPlaceIsBusy(place: string) {
  const inside = (path: string) => lectureIsIn(path, place);
  if (recordButton.classList.contains("recording") && (recordInto.value === place || recordInto.value.startsWith(`${place}/`))) {
    return "It's recording into this one. Stop recording first";
  }
  if ([...busyLectures].some(inside)) return "A lecture in here is still transcribing. Try again when it's done";
  return null;
}

// a renamed, moved or removed folder: what's in progress on the lectures inside follows them.
// into: where they are now (null is the top). removing a folder drops everything in it, its
// sections' lectures too, right where the folder was
function followPlace(old: string, into: string | null, removed = false) {
  for (const { path } of allLectures) {
    if (!lectureIsIn(path, old)) continue;
    const at = path.lastIndexOf(`/${old}/`);
    if (at < 0) continue;
    const inside = removed ? fileOf(path) : path.slice(at + old.length + 2);
    followMove(path, `${path.slice(0, at)}/${into ? `${into}/` : ""}${inside}`);
  }
}

// a renamed or moved folder keeps being open or closed, and so do the folders inside it
function renamePlaceInMemory(old: string, renamed: string) {
  followPlace(old, renamed);
  for (const closed of [...closedFolders]) {
    if (closed === old || closed.startsWith(`${old}/`)) {
      closedFolders.delete(closed);
      closedFolders.add(renamed + closed.slice(old.length));
    }
  }
  saveClosedFolders();
}

// a text box at the top of a list for naming something new
function askForName(list: HTMLElement, placeholder: string, create: (name: string) => Promise<unknown>) {
  const item = document.createElement("li");
  const spot = document.createElement("span");
  item.append(spot);
  list.prepend(item);
  editInPlace(spot, "", placeholder, async (name) => {
    if (name) await create(name);
  });
}

// --- dragging lectures ---
// each list is basically an array, picking a lecture up leaves a gap that follows the mouse.
// using plain mouse events since the web view's drag and drop didn't work

const sidebarScroll = document.querySelector<HTMLElement>(".sidebar-scroll")!;
const DRAG_START_DISTANCE = 5;
const SCROLL_EDGE = 56;
const FASTEST_SCROLL = 14; // px per frame, right at the edge
const SLIDE_MS = 180;

type Drag = {
  row: HTMLElement;
  path: string;
  fromFolder: string | null;
  startY: number;
  startX: number;
  offsetX: number;
  offsetY: number;
  pointerId: number;
  lastX: number;
  lastY: number;
  ghost?: HTMLElement;
  // a closed or empty folder that got opened so it could be dropped into
  openedList?: HTMLElement;
};

let drag: Drag | undefined;
let scrollFrame = 0;
// a drag ends with a click on whatever was under the mouse, this swallows it
let swallowNextClick = false;

function startPress(event: PointerEvent, row: HTMLElement) {
  if (!editing || event.button !== 0 || drag) return;
  // the move menu, delete and the rename box keep working as normal
  if ((event.target as HTMLElement).closest("select, input, .icon-button")) return;

  const box = row.getBoundingClientRect();
  drag = {
    row,
    path: row.dataset.path ?? "",
    fromFolder: row.dataset.folder ?? null,
    startX: event.clientX,
    startY: event.clientY,
    offsetX: event.clientX - box.left,
    offsetY: event.clientY - box.top,
    pointerId: event.pointerId,
    lastX: event.clientX,
    lastY: event.clientY,
  };
}

function beginDragging(current: Drag) {
  const box = current.row.getBoundingClientRect();
  const ghost = current.row.cloneNode(true) as HTMLElement;
  ghost.classList.add("drag-ghost");
  ghost.style.width = `${box.width}px`;
  document.body.append(ghost);
  current.ghost = ghost;
  // the row itself stays in the list as the empty slot
  current.row.classList.add("drop-slot");
  document.body.classList.add("dragging-lecture");
}

// the copy follows the mouse but never leaves the list area (under New folder, above the bottom)
function placeGhost(current: Drag) {
  if (!current.ghost) return;
  const area = sidebarScroll.getBoundingClientRect();
  const height = current.ghost.offsetHeight;
  const x = Math.min(Math.max(current.lastX - current.offsetX, area.left), area.right - current.ghost.offsetWidth);
  const y = Math.min(Math.max(current.lastY - current.offsetY, area.top), area.bottom - height);
  current.ghost.style.transform = `translate(${x}px, ${y}px)`;
}

// every row and folder in the list, for sliding them when the slot moves
function slidingItems() {
  return [...lectureList.querySelectorAll<HTMLElement>(".lecture-row, .folder-header")].filter(
    (item) => !item.classList.contains("drop-slot"),
  );
}

// moves the slot and slides the other rows into place
function moveSlot(current: Drag, list: HTMLElement, before: Element | null) {
  if (current.row.parentElement === list && current.row.nextElementSibling === before) return;

  const items = slidingItems();
  const oldTops = new Map(items.map((item) => [item, item.getBoundingClientRect().top]));
  list.insertBefore(current.row, before);

  for (const item of items) {
    const shift = (oldTops.get(item) ?? 0) - item.getBoundingClientRect().top;
    if (Math.abs(shift) < 1) continue;
    item.animate([{ transform: `translateY(${shift}px)` }, { transform: "translateY(0)" }], {
      duration: SLIDE_MS,
      easing: "cubic-bezier(0.23, 1, 0.32, 1)",
    });
  }
}

// the rows in a list the slot can go between (not the slot itself, not folders)
function rowsIn(list: HTMLElement) {
  return [...list.children].filter(
    (child): child is HTMLElement => child.classList.contains("lecture-row") && !child.classList.contains("drop-slot"),
  );
}

// the first row whose middle is below the mouse, the slot goes right before it
function rowAfter(list: HTMLElement, y: number) {
  return rowsIn(list).find((row) => {
    const box = row.getBoundingClientRect();
    return y < box.top + box.height / 2;
  }) ?? null;
}

// works out where the lecture would land and moves the slot there
function updateSlot(current: Drag) {
  const area = sidebarScroll.getBoundingClientRect();
  // the copy can't leave the list, so neither can where it lands
  const x = Math.min(Math.max(current.lastX, area.left + 1), area.right - 1);
  const y = Math.min(Math.max(current.lastY, area.top + 1), area.bottom - 1);

  // ignore the slot itself when looking at what's under the mouse
  current.row.style.pointerEvents = "none";
  const under = document.elementFromPoint(x, y) as HTMLElement | null;
  current.row.style.pointerEvents = "";
  if (!under) return;

  const folder = under.closest<HTMLElement>(".folder");
  if (folder) {
    const list = folder.querySelector<HTMLElement>(":scope > .folder-lectures")!;
    // over a closed or empty folder's name: open it so there's somewhere to drop
    if (list.hidden) {
      if (current.openedList && current.openedList !== list) current.openedList.hidden = true;
      list.hidden = false;
      current.openedList = list;
    }
    const overHeader = under.closest(".folder-header")?.parentElement === folder;
    moveSlot(current, list, overHeader ? (rowsIn(list)[0] ?? null) : rowAfter(list, y));
    return;
  }

  // main list, but skip the little gaps between folders so the slot doesn't jump around
  const looseRow = under.closest(".lecture-row")?.parentElement === lectureList;
  const belowList = under === sidebarScroll;
  if (looseRow || belowList) moveSlot(current, lectureList, rowAfter(lectureList, y));
}

// scrolls the list when you hold near the top or bottom (only after moving toward that edge)
function autoScroll() {
  scrollFrame = 0;
  if (!drag?.ghost) return;

  const box = sidebarScroll.getBoundingClientRect();
  const fromTop = drag.lastY - box.top;
  const fromBottom = box.bottom - drag.lastY;
  const topZone = Math.min(SCROLL_EDGE, drag.startY - box.top - 4);
  const bottomZone = Math.min(SCROLL_EDGE, box.bottom - drag.startY - 4);
  const closeness = (distance: number, zone: number) => Math.min(1, Math.max(0, 1 - distance / zone));
  let speed = 0;
  if (fromTop < topZone) speed = -FASTEST_SCROLL * closeness(fromTop, topZone);
  else if (fromBottom < bottomZone) speed = FASTEST_SCROLL * closeness(fromBottom, bottomZone);

  const bottom = sidebarScroll.scrollHeight - sidebarScroll.clientHeight;
  const next = Math.min(bottom, Math.max(0, sidebarScroll.scrollTop + speed));
  if (speed === 0 || Math.abs(next - sidebarScroll.scrollTop) < 0.5) return;

  sidebarScroll.scrollTop = next;
  // the list moved under the mouse, so where it would land may have changed
  updateSlot(drag);
  scrollFrame = requestAnimationFrame(autoScroll);
}

// the recordings' file names in a list, top to bottom, with the slot where it is
function filesIn(list: HTMLElement) {
  return [...list.children]
    .filter((child): child is HTMLElement => child.classList.contains("lecture-row"))
    .map((row) => (row.dataset.path ?? "").split("/").pop() ?? "");
}

async function endDrag(drop: boolean) {
  const current = drag;
  drag = undefined;
  cancelAnimationFrame(scrollFrame);
  scrollFrame = 0;
  if (!current?.ghost) return;

  swallowNextClick = true;
  setTimeout(() => (swallowNextClick = false), 0);
  current.ghost.remove();
  document.body.classList.remove("dragging-lecture");

  if (!drop) {
    await refreshLectureList();
    return;
  }

  const list = current.row.parentElement as HTMLElement;
  const toFolder = list.closest<HTMLElement>(".folder")?.dataset.folder ?? null;
  const files = filesIn(list);
  current.row.classList.remove("drop-slot");

  if (toFolder !== current.fromFolder && moveWhenDone(current.path, toFolder)) {
    await refreshLectureList();
    return;
  }
  try {
    if (toFolder !== current.fromFolder) {
      const newPath = await moveLectureFile(current.path, toFolder);
      if (toFolder) closedFolders.delete(toFolder);
      saveClosedFolders();
      if (currentPath === current.path) await openLecture(newPath);
    }
    await invoke("save_order", { folder: toFolder, files });
  } catch (error) {
    statusText.textContent = String(error);
  }
  await refreshLectureList();
}

document.addEventListener("pointermove", (event) => {
  if (!drag || event.pointerId !== drag.pointerId) return;
  drag.lastX = event.clientX;
  drag.lastY = event.clientY;

  if (!drag.ghost) {
    const moved = Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY);
    if (moved < DRAG_START_DISTANCE) return;
    beginDragging(drag);
  }
  event.preventDefault();
  placeGhost(drag);
  updateSlot(drag);
  if (!scrollFrame) scrollFrame = requestAnimationFrame(autoScroll);
});

document.addEventListener("pointerup", (event) => {
  if (!drag || event.pointerId !== drag.pointerId) return;
  if (drag.ghost) endDrag(true);
  else drag = undefined;
});
document.addEventListener("pointercancel", () => endDrag(false));
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && drag) endDrag(false);
});
// --- dragging a folder into a course or folder, or back out to the top ---

type FolderDrag = {
  header: HTMLElement;
  place: Place;
  startX: number;
  startY: number;
  offsetX: number;
  offsetY: number;
  pointerId: number;
  ghost?: HTMLElement;
  // where it would go: a course or folder, "" for the top, null for nowhere
  into: string | null;
  // why it can't go into the course or folder it's over, shown on the ghost and after the drop
  refused: string | null;
};

let folderDrag: FolderDrag | undefined;

function startFolderPress(event: PointerEvent, header: HTMLElement, place: Place) {
  if (event.button !== 0 || drag || folderDrag) return;
  if ((event.target as HTMLElement).closest("select, input, .icon-button")) return;
  const box = header.getBoundingClientRect();
  folderDrag = {
    header,
    place,
    startX: event.clientX,
    startY: event.clientY,
    offsetX: event.clientX - box.left,
    offsetY: event.clientY - box.top,
    pointerId: event.pointerId,
    into: null,
    refused: null,
  };
}

// courses stay at the top, and folders go three deep at most, counting the ones inside the one
// being moved. same rules as move_place in rust, said before you let go
function whyItCantGoIn(place: Place, into: string): string | null {
  if (place.course) return `${place.name} is a course, so it stays at the top`;
  if (depthOf(into) + 1 + levelsInside(place.path) <= MOST_FOLDERS) return null;
  return levelsInside(place.path) > 0 ? `${place.name} has folders inside it, so it can't go that deep. ${TOO_DEEP}` : TOO_DEEP;
}

// the course or folder under the mouse that it can go into, or the top itself ("").
// over a section it can't go into, the unit or course around it is tried next, so dragging a
// unit across a course's sections still lands in the course. refused says why when nothing fits
function folderTarget(current: FolderDrag, x: number, y: number): { into: string | null; refused: string | null } {
  const under = document.elementFromPoint(x, y) as HTMLElement | null;
  if (!under || !under.closest("#sidebar-scroll, .sidebar-scroll, #lecture-list")) return { into: null, refused: null };
  const own = current.place.path;
  const parent = parentOf(own) ?? "";
  let folder = folderUnder(under, y);
  if (!folder) return { into: parent ? "" : null, refused: null };
  let refused: string | null = null;
  while (folder) {
    const path = folder.dataset.folder ?? "";
    // its own spot, inside itself, or where it already is
    if (path === own || path.startsWith(`${own}/`) || path === parent) return { into: null, refused };
    const why = whyItCantGoIn(current.place, path);
    if (!why) return { into: path, refused: null };
    refused ??= why;
    folder = folder.parentElement?.closest<HTMLElement>(".folder") ?? null;
  }
  return { into: null, refused };
}

function showFolderTarget(into: string | null) {
  for (const header of lectureList.querySelectorAll(".folder-header.drop-target")) header.classList.remove("drop-target");
  lectureList.classList.toggle("drop-target", into === "");
  if (!into) return;
  const folder = [...lectureList.querySelectorAll<HTMLElement>(".folder")].find((item) => item.dataset.folder === into);
  folder?.querySelector(":scope > .folder-header")?.classList.add("drop-target");
}

document.addEventListener("pointermove", (event) => {
  const current = folderDrag;
  if (!current || event.pointerId !== current.pointerId) return;
  if (!current.ghost) {
    if (Math.hypot(event.clientX - current.startX, event.clientY - current.startY) < DRAG_START_DISTANCE) return;
    const ghost = current.header.cloneNode(true) as HTMLElement;
    ghost.classList.add("drag-ghost");
    ghost.style.width = `${current.header.getBoundingClientRect().width}px`;
    document.body.append(ghost);
    current.ghost = ghost;
    current.header.classList.add("drop-slot");
    document.body.classList.add("dragging-lecture");
  }
  event.preventDefault();
  // just under the pointer, so the course it's over (and its highlight) stays in view
  current.ghost.style.transform = `translate(${event.clientX - current.offsetX + 12}px, ${event.clientY + 14}px)`;
  current.ghost.style.pointerEvents = "none";
  // over a course or folder it can't go into: nothing lights up, and the ghost says why
  const target = folderTarget(current, event.clientX, event.clientY);
  current.refused = target.refused;
  current.into = target.into;
  showFolderTarget(current.into);
  showWhyNot(current.ghost, current.refused);
});

function showWhyNot(ghost: HTMLElement, why: string | null) {
  let note = ghost.querySelector<HTMLElement>(".drag-ghost-note");
  if (!why) {
    note?.remove();
    return;
  }
  if (!note) {
    note = document.createElement("p");
    note.className = "drag-ghost-note";
    ghost.append(note);
  }
  note.textContent = why;
}

async function endFolderDrag(drop: boolean) {
  const current = folderDrag;
  folderDrag = undefined;
  if (!current?.ghost) return;
  swallowNextClick = true;
  setTimeout(() => (swallowNextClick = false), 0);
  current.ghost.remove();
  current.header.classList.remove("drop-slot");
  document.body.classList.remove("dragging-lecture");
  showFolderTarget(null);
  // let go over a course it can't go into: say why where it stays readable
  if (drop && current.refused) statusText.textContent = current.refused;
  if (!drop || current.into === null) return;

  const into = current.into || null;
  const busy = whyPlaceIsBusy(current.place.path);
  if (busy) {
    statusText.textContent = busy;
    await refreshLectureList();
    return;
  }
  try {
    const moved = await invoke<string>("move_place", { path: current.place.path, into });
    // it keeps being open or closed, and its course opens to show where it went
    renamePlaceInMemory(current.place.path, moved);
    // the course and unit around it open too, so you can see where it went
    for (let open = into; open; open = parentOf(open)) closedFolders.delete(open);
    saveClosedFolders();
    statusText.textContent = `Moved ${current.place.name} ${into ? `into ${placeLabel(into)}` : "to the top"}`;
  } catch (error) {
    statusText.textContent = String(error);
  }
  await refreshLectureList();
}

document.addEventListener("pointerup", (event) => {
  if (!folderDrag || event.pointerId !== folderDrag.pointerId) return;
  if (folderDrag.ghost) endFolderDrag(true);
  else folderDrag = undefined;
});
document.addEventListener("pointercancel", () => endFolderDrag(false));
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && folderDrag) endFolderDrag(false);
});

window.addEventListener("blur", () => {
  if (folderDrag) endFolderDrag(false);
  if (drag) endDrag(false);
});
document.addEventListener(
  "click",
  (event) => {
    if (!swallowNextClick) return;
    swallowNextClick = false;
    event.stopPropagation();
    event.preventDefault();
  },
  true,
);

async function moveLecture(path: string, folder: string | null) {
  if (moveWhenDone(path, folder)) {
    await refreshLectureList();
    return;
  }
  try {
    const newPath = await moveLectureFile(path, folder);
    if (folder) closedFolders.delete(folder);
    saveClosedFolders();
    if (currentPath === path) await openLecture(newPath);
    await refreshLectureList();
  } catch (error) {
    statusText.textContent = String(error);
  }
}

// swaps some text for a text box. enter or clicking away saves, escape cancels
// names aren't sentences: no spell check, autocorrect or suggestions. macOS's spell checker
// was timing out on every key (NSSpellServer in the terminal) and that made typing stutter
function plainTyping(input: HTMLInputElement) {
  input.spellcheck = false;
  input.autocomplete = "off";
  input.setAttribute("autocorrect", "off");
  input.setAttribute("autocapitalize", "off");
  input.setAttribute("writingsuggestions", "false");
}

// an inline name box is open in the sidebar (renaming, or naming a new folder)
function namingInSidebar() {
  return lectureList.querySelector(".inline-input") !== null;
}

function editInPlace(shown: HTMLElement, value: string, placeholder: string, save: (value: string) => Promise<void>) {
  const input = document.createElement("input");
  input.className = "inline-input";
  plainTyping(input);
  input.value = value;
  input.placeholder = placeholder;
  input.setAttribute("aria-label", placeholder);
  shown.replaceWith(input);
  input.focus();
  input.select();

  let finished = false;
  async function finish(keep: boolean) {
    if (finished) return;
    finished = true;
    try {
      if (keep && input.value.trim() !== value) await save(input.value.trim());
    } catch (error) {
      statusText.textContent = String(error);
    }
    // taken out first, so the refresh doesn't wait for it
    input.remove();
    await refreshLectureList();
  }

  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") finish(true);
    if (event.key === "Escape") finish(false);
  });
  input.addEventListener("blur", () => finish(true));
}

function setEditing(on: boolean) {
  editing = on;
  lectureList.classList.toggle("editing", on);
  editListButton.textContent = on ? "Done" : "Edit";
  editListButton.setAttribute("aria-pressed", String(on));
  editBar.hidden = !on;
  refreshLectureList();
}

editListButton.addEventListener("click", () => setEditing(!editing));

// a new course opens its page right away, so word fixes can go in
newCourseButton.addEventListener("click", () => {
  askForName(lectureList, "Course name", async (name) => {
    const path = await invoke<string>("create_place", { name, parent: null, course: true });
    await refreshLectureList();
    await openCourse(path);
  });
});

newFolderButton.addEventListener("click", () => {
  askForName(lectureList, "Folder name", (name) => invoke("create_place", { name, parent: null, course: false }));
});

// puts <mark> around every match without ever treating the text as HTML
function highlightMatches(text: string, query: string) {
  const fragment = document.createDocumentFragment();
  const lowerText = text.toLowerCase();
  const lowerQuery = query.toLowerCase();
  let position = 0;

  while (position < text.length) {
    const found = lowerText.indexOf(lowerQuery, position);
    if (found === -1) break;

    fragment.append(text.slice(position, found));
    const match = document.createElement("mark");
    match.textContent = text.slice(found, found + query.length);
    fragment.append(match);
    position = found + query.length;
  }
  fragment.append(text.slice(position));
  return fragment;
}

async function runSearch() {
  const query = searchInput.value.trim();

  // empty search box shows the normal lecture list again
  if (!query) {
    searchResults.hidden = true;
    lectureList.hidden = false;
    sidebarEmpty.hidden = lectureList.children.length > 0;
    return;
  }

  const hits = await invoke<SearchHit[]>("search_lectures", { query });
  searchResults.replaceChildren();

  for (const hit of hits) {
    const item = document.createElement("li");
    const button = document.createElement("button");
    const where = document.createElement("span");
    const text = document.createElement("span");

    button.type = "button";
    button.className = "search-hit";
    where.className = "lecture-date";
    text.className = "search-text";

    where.textContent = `${formatDate(hit.recorded_at)} · ${formatTime(hit.start_ms)}`;
    text.append(highlightMatches(hit.text, query));

    button.append(where, text);
    button.addEventListener("click", () => openFromList(hit.path, hit.line_index));
    item.append(button);
    searchResults.append(item);
  }

  lectureList.hidden = true;
  searchResults.hidden = false;
  sidebarEmpty.textContent = `Nothing found for "${query}"`;
  sidebarEmpty.hidden = hits.length > 0;
}

// wait until typing pauses so we don't search on every key
searchInput.addEventListener("input", () => {
  clearTimeout(searchTimeout);
  searchTimeout = setTimeout(() => {
    runSearch().catch((error) => (statusText.textContent = String(error)));
  }, 200);
});

// the open lecture is gone (deleted), so clear the player and the transcript
function forgetOpenLecture() {
  player.pause();
  player.removeAttribute("src");
  currentPath = "";
  segments = [];
  playback.hidden = true;
  showTitleSuggestion();
  if (studying) {
    studying = false;
    if (page === "cards") drawDecks();
  }
}

exportButton.addEventListener("click", async () => {
  try {
    const exportedPath = await invoke<string>("export_lecture", {
      path: currentPath,
      title: `${lectureTitle.textContent}, ${lectureWhen.textContent}`,
      math: showingMath(),
    });
    // just the file name, the full path has your Mac username in it
    const fileName = exportedPath.split("/").pop();
    statusText.textContent = `Exported ${fileName}, it's open in Finder`;
  } catch (error) {
    statusText.textContent = String(error);
  }
});

// whisper reports how far it has gotten while transcribing a saved lecture
let transcribingTotalMs = 0;
let transcribingLabel = "";

// the bar under the status line while a whole lecture is transcribed
const transcribeBar = document.querySelector<HTMLElement>("#transcribe-bar")!;

function showTranscribeBar(percent: number | null) {
  transcribeBar.hidden = percent === null;
  const value = Math.round(Math.min(100, Math.max(0, percent ?? 0)));
  transcribeBar.style.setProperty("--done", `${value}%`);
  transcribeBar.setAttribute("aria-valuenow", String(value));
}

let transcribingDoneMs = 0;
let coolingDown = false;

function showTranscribing() {
  const cooling = coolingDown ? ". Pausing to let your Mac cool down" : "";
  statusText.textContent = `${transcribingLabel}: ${formatTime(transcribingDoneMs)} of ${formatTime(transcribingTotalMs)}${cooling}`;
}

// a whole file takes short breaks when the Mac warms up (transcribe_file in lib.rs)
listen<boolean>("file-resting", (event) => {
  if (!transcribingLabel) return;
  coolingDown = event.payload;
  showTranscribing();
});

listen<number>("transcribe-progress", (event) => {
  if (!transcribingLabel) return;
  const done = Math.min(event.payload, transcribingTotalMs);
  transcribingDoneMs = done;
  showTranscribing();
  if (transcribingTotalMs > 0) showTranscribeBar((done / transcribingTotalMs) * 100);
});

// the lecture being transcribed again, if one is. its button turns into Cancel
let retranscribing = "";

// Cancel only on the lecture it's working on. any other lecture just can't start one yet
function showRetranscribeButton() {
  const working = retranscribing !== "";
  const here = working && retranscribing === currentPath;
  retranscribeButton.textContent = here ? "Cancel" : "Transcribe again";
  retranscribeButton.title = here ? "Stop, and keep the transcript you had" : "Run this lecture through the speech model again";
  retranscribeButton.disabled = (working && !here) || importing;
  showLectureActions();
}

// runs the lecture through the speech model again, the old transcript is kept as .before.json.
// nothing on disk changes until it's done, so Cancel leaves the lecture exactly as it was
retranscribeButton.addEventListener("click", async () => {
  if (retranscribing) {
    retranscribeButton.disabled = true;
    retranscribeButton.textContent = "Cancelling…";
    invoke("cancel_transcribing").catch(() => {});
    return;
  }
  // one transcription at a time (another lecture, an import, or one from last time), or two
  // speech models would run at once
  if (transcribingLabel) {
    statusText.textContent = "Wait for the transcription to finish";
    return;
  }
  const path = currentPath;
  retranscribing = path;
  busyLectures.add(path);
  recordButton.disabled = true;
  showRetranscribeButton();
  statusText.textContent = "Transcribing this lecture again. A 75 minute class takes about 6 to 8 minutes";
  transcribingTotalMs = player.duration > 0 ? player.duration * 1000 : (segments[segments.length - 1]?.end_ms ?? 0);
  transcribingLabel = "Transcribing again";
  transcribingDoneMs = 0;
  coolingDown = false;
  showTranscribeBar(0);
  const started = Date.now();

  try {
    const transcript = await invoke<Transcript>("retranscribe", { path });
    transcribingLabel = "";
    // only show it if they're still looking at the same lecture
    if (currentPath === path) showTranscript(path, transcript);
    if (showUnsure()) crossCheck(path);
    const seconds = Math.round((Date.now() - started) / 1000);
    statusText.textContent = `Transcribed again in ${tookWords(seconds)}. The old version is saved next to it as .before.json`;
    await refreshLectureList();
  } catch (error) {
    transcribingLabel = "";
    statusText.textContent = String(error) === "Cancelled" ? "Cancelled. The transcript is the same as before" : String(error);
  } finally {
    showTranscribeBar(null);
    retranscribing = "";
    recordButton.disabled = false;
    showRetranscribeButton();
    await doneWith(path);
  }
});

// --- recording ---

// only needed if it couldn't transcribe during class (like if the model wasn't installed yet)
// --- moving a lecture: the one place it happens, so what's in progress on it follows ---
// notes, flashcards, a name or a check being made for a lecture you move keep going (Pro saves
// them by the file's name), and Pro tells the window about them at the new place. what the
// window was keeping for the old place moves along, so it doesn't sit there as "Making…"
async function moveLectureFile(path: string, folder: string | null): Promise<string> {
  const newPath = await invoke<string>("move_lecture", { path, folder });
  followMove(path, newPath);
  return newPath;
}

function followMove(from: string, to: string) {
  if (from === to) return;
  // the path itself, or inside a key like "cards|<path>|" or "<path>|style|point"
  const moved = (key: string) => {
    if (key === from) return to;
    if (key.startsWith(`${from}|`)) return to + key.slice(from.length);
    const inside = key.indexOf(`|${from}|`);
    return inside >= 0 ? key.slice(0, inside + 1) + to + key.slice(inside + 1 + from.length) : null;
  };
  const maps: Map<string, unknown>[] = [namingNow, nameNotes, notesWriting, notesTrouble, fixing, cardsMaking, cardsTrouble, checkingNow, checkTrouble, practiceReady, practiceMaking, practiceTrouble, topicsMaking];
  for (const map of maps) {
    for (const [key, value] of [...map]) {
      const now = moved(key);
      if (now === null) continue;
      map.delete(key);
      map.set(now, value);
    }
  }
  const sets: Set<string>[] = [askedForName, cancelling, tooLongLectures, testPicked];
  for (const set of sets) {
    for (const key of [...set]) {
      const now = moved(key);
      if (now === null) continue;
      set.delete(key);
      set.add(now);
    }
  }
  // a test or a review you're partway through keeps finding its lectures
  const inHand = [...(testRun?.questions ?? []), ...(testRun?.exam ?? []), ...testExamMoments, ...(reviewRun?.cards ?? [])];
  for (const each of inHand) if (each.path === from) each.path = to;
  if (testLecture === from) testLecture = to;
  if (from in nameSuggestions) {
    nameSuggestions[to] = nameSuggestions[from];
    delete nameSuggestions[from];
  }
}

// --- lectures being transcribed can't move yet ---
// the transcript is written next to the sound when it's done, so moving one mid-way split them
// apart (Dec 3). a move asked for then waits, and happens as soon as it's finished

const busyLectures = new Set<string>();
const movesWhenDone = new Map<string, string | null>();

// true if it's busy and the move will happen later
function moveWhenDone(path: string, folder: string | null): boolean {
  if (!busyLectures.has(path)) return false;
  movesWhenDone.set(path, folder);
  const where = folder ? folder.split("/").pop() : "Lectures";
  statusText.textContent = `It'll move to ${where} when it's done transcribing`;
  return true;
}

// call once a lecture's transcribing (and naming, for imports) is done. returns where it is now
async function doneWith(path: string): Promise<string> {
  busyLectures.delete(path);
  if (!movesWhenDone.has(path)) return path;
  const folder = movesWhenDone.get(path) ?? null;
  movesWhenDone.delete(path);
  try {
    const newPath = await moveLectureFile(path, folder);
    if (folder) closedFolders.delete(folder);
    saveClosedFolders();
    if (currentPath === path) await openLecture(newPath);
    await refreshLectureList();
    return newPath;
  } catch (error) {
    statusText.textContent = String(error);
    return path;
  }
}

// "48 seconds", "6 min 12 s"
function tookWords(seconds: number) {
  return seconds < 60 ? countOf(seconds, "second") : `${Math.floor(seconds / 60)} min${seconds % 60 ? ` ${seconds % 60} s` : ""}`;
}

async function transcribe(path: string, marks: number[], totalMs: number) {
  busyLectures.add(path);
  statusText.textContent = "Transcribing...";
  transcribingTotalMs = totalMs;
  transcribingLabel = "Transcribing";
  transcribingDoneMs = 0;
  coolingDown = false;
  showTranscribeBar(0);
  const started = Date.now();

  try {
    const transcript = await invoke<Transcript>("transcribe", { path, marks });
    const seconds = Math.round((Date.now() - started) / 1000);
    statusText.textContent = `Transcribed in ${tookWords(seconds)}`;
    showTranscript(path, transcript);
    if (segments.length > 0 && page === "record") setPage("lectures");
    if (showUnsure()) crossCheck(path);
  } finally {
    transcribingLabel = "";
    showTranscribeBar(null);
  }
}

markButton.addEventListener("click", () => {
  invoke("mark_moment").catch((error) => (statusText.textContent = String(error)));
});

recordButton.addEventListener("click", async () => {
  const isRecording = recordButton.classList.contains("recording");
  // disable the button so it can't be double clicked while waiting on rust
  recordButton.disabled = true;

  try {
    if (isRecording) {
      // stop recording. most of it is already transcribed, this just finishes the last bit
      clearInterval(timerInterval);
      const recordedMs = Date.now() - startTime;
      statusText.textContent = "Finishing the transcript...";
      const stopped = await invoke<StoppedRecording>("stop_recording");
      setRecording(false);
      progressText.textContent = "";

      if (stopped.transcript) {
        const markNote = stopped.marks.length > 0 ? `, ${stopped.marks.length} marked` : "";
        statusText.textContent = `Transcript ready${markNote}`;
        showTranscript(stopped.path, stopped.transcript);
        if (segments.length > 0) setPage("lectures");
        if (showUnsure()) crossCheck(stopped.path);
      } else {
        try {
          await transcribe(stopped.path, stopped.marks, recordedMs);
        } finally {
          await doneWith(stopped.path);
        }
      }
      await refreshLectureList();
    } else {
      // class comes first: a recovery still transcribing stops (it's picked up next time)
      if (recovering) {
        stopRecovering = true;
        statusText.textContent = "Stopping the transcribing first...";
        await invoke("cancel_transcribing").catch(() => {});
        await recovering;
      }

      // the tick sound needs this, and it has to be made after a click
      audioContext ??= new AudioContext();

      // start recording and the timer
      player.pause();
      await invoke("start_recording", { folder: recordInto.value || null });
      saveToPickedByHand = false;
      startTime = Date.now();
      markCount = 0;
      timer.textContent = "0:00";
      startTimeline();
      timerInterval = setInterval(() => {
        timer.textContent = clockTime(Date.now() - startTime);
      }, 250);
      statusText.textContent = "Recording. Press ⌥⌘M anytime to mark a moment";
      invoke<string | null>("low_space")
        .then((words) => words && showToast(words, 10000))
        .catch(() => {});
      progressText.textContent = "";
      playback.hidden = true;
      setRecording(true);
    }
  } catch (error) {
    statusText.textContent = String(error);
    // a Stop that failed still stopped: rust let go of the recording, and its sound is saved
    // for next time. left as it was, the button said Stop forever and every press said "Not recording"
    if (isRecording) {
      setRecording(false);
      progressText.textContent = "";
    }
  } finally {
    recordButton.disabled = false;
  }
});

// --- courses ---
// any folder can be a course. its word list fixes how those words come out in its lectures

type CourseWord = { word: string; heard_as: string[] };
type CourseExam = { name: string; date: string };
type ExamChoice = { file: string; at_ms: number; exam: string | null; added: boolean };
type Course = { subject: string | null; words: CourseWord[]; exams?: CourseExam[]; exam_choices?: ExamChoice[] };

let openCourseName = "";
let openCourseSettings: Course = { subject: null, words: [] };

// which course a new recording goes into, remembered between launches
// "Save to" follows whatever you're looking at: open a lecture in Calculus 2 (or its course page)
// and new recordings go there too. you can still pick something else before recording
// once you pick Save to yourself, it stays on your pick until it's used for a recording or an
// import. before (Dec 5) opening a lecture in 6.1 quietly switched a 6.2 you'd just picked back
let saveToPickedByHand = false;
recordInto.addEventListener("change", () => (saveToPickedByHand = true));

function setSaveTo(place: string | null) {
  if (recordButton.classList.contains("recording") || saveToPickedByHand) return;
  recordInto.value = place && places.some((known) => known.path === place) ? place : "";
}

// the course or folder a lecture is in, from its path ("…/Calculus 2/Homework/lecture-1.wav")
function placeOfLecture(path: string) {
  const folder = path.slice(0, path.lastIndexOf("/"));
  const matches = places.filter((place) => folder.endsWith(`/${place.path}`));
  // the longest match, so a lecture in "Calculus 2/Homework" isn't put in "Calculus 2"
  return matches.sort((a, b) => b.path.length - a.path.length)[0]?.path ?? null;
}

function updateRecordInto() {
  const wanted = recordInto.value;
  recordInto.replaceChildren(
    new Option("Lectures", ""),
    ...places.map((place) => new Option(placeLabel(place.path), place.path)),
  );
  recordInto.value = places.some((place) => place.path === wanted) ? wanted : "";
  recordIntoLabel.hidden = places.length === 0;
}


async function openCourse(folder: string) {
  if (recordButton.classList.contains("recording")) return;
  // a note waiting for a new exam belongs to the course it was in
  pendingExamMove = null;
  try {
    openCourseSettings = await invoke<Course>("course_settings", { folder });
  } catch (error) {
    statusText.textContent = String(error);
    return;
  }
  openCourseName = folder;
  courseName.textContent = folder;
  showCourseCount();
  courseSubject.value = openCourseSettings.subject ?? "";
  courseStatus.textContent = "";
  setSaveTo(folder);
  drawWords();
  drawExamDates();
  loadCourseExams();

  setup.hidden = true;
  recorder.hidden = true;
  playback.hidden = true;
  coursePage.hidden = false;
  if (page !== "lectures") setPage("lectures");
  heardInput.focus();
}

// "26 lectures" next to the subject
const courseCount = document.querySelector<HTMLElement>("#course-count")!;

function showCourseCount() {
  const count = allLectures.filter((lecture) => lectureIsIn(lecture.path, openCourseName)).length;
  courseCount.textContent = count === 1 ? "1 lecture" : `${count} lectures`;
}

// Word fixes and Exams side by side when there's room, tabs when there isn't. it goes by the
// room around the page, since the page itself is narrower until it's side by side
const courseArea = coursePage.parentElement!;
new ResizeObserver(() => {
  const style = getComputedStyle(courseArea);
  const room = courseArea.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  if (room <= 0) return;
  coursePage.classList.toggle("side-by-side", room >= 860);
}).observe(courseArea);

function closeCourse() {
  coursePage.hidden = true;
  recorder.hidden = false;
  playback.hidden = segments.length === 0;
  // the open lecture may have just had words fixed
  if (currentPath.includes(`/${openCourseName}/`)) openLecture(currentPath);
}

// the word fixes button on the course you're looking at stays lit. watches the page and the
// list, since a few places hide the page and the list gets rebuilt all the time
function markCoursePage() {
  document.querySelectorAll<HTMLElement>(".course-button").forEach((button) => {
    const folder = button.closest<HTMLElement>(".folder")?.dataset.folder;
    button.classList.toggle("on-page", !coursePage.hidden && folder === openCourseName);
  });
}
const watchCoursePage = new MutationObserver(markCoursePage);
watchCoursePage.observe(coursePage, { attributes: true, attributeFilter: ["hidden"] });
watchCoursePage.observe(lectureList, { childList: true });

function drawWords() {
  wordList.replaceChildren(
    ...openCourseSettings.words.map((entry, index) => {
      const item = document.createElement("li");
      item.className = "word-row";
      const text = document.createElement("div");
      text.className = "word-fix";
      const wrote = document.createElement("span");
      wrote.className = "wrote";
      wrote.textContent = entry.heard_as.length > 0 ? entry.heard_as.join(", ") : "capitals";
      if (entry.heard_as.length === 0) wrote.classList.add("plain");
      const arrow = document.createElement("span");
      arrow.className = "arrow";
      arrow.textContent = "→";
      arrow.setAttribute("aria-label", "becomes");
      const word = document.createElement("span");
      word.className = "word";
      word.textContent = entry.word;
      text.append(wrote, arrow, word);

      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "icon-button";
      remove.innerHTML = icons.trash;
      remove.setAttribute("aria-label", `Remove ${entry.word}`);
      remove.addEventListener("click", () => {
        openCourseSettings.words.splice(index, 1);
        saveCourse();
      });

      item.append(text, remove);
      return item;
    }),
  );
}

// true once it's saved and read back
async function saveCourse() {
  try {
    const changed = await invoke<number>("save_course", { folder: openCourseName, course: openCourseSettings });
    openCourseSettings = await invoke<Course>("course_settings", { folder: openCourseName });
    drawWords();
    drawExamDates();
    loadCourseExams();
    courseStatus.textContent = changed > 0 ? `Fixed ${changed} ${changed === 1 ? "lecture" : "lectures"}` : "";
    await refreshLectureList();
    return true;
  } catch (error) {
    courseStatus.textContent = String(error);
    return false;
  }
}

wordForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const word = wordInput.value.trim();
  if (!word) {
    wordInput.focus();
    return;
  }
  const heardAs = heardInput.value.split(",").map((heard) => heard.trim()).filter(Boolean);

  // adding a word that's already there just adds to what it's heard as
  const existing = openCourseSettings.words.find((entry) => entry.word.toLowerCase() === word.toLowerCase());
  if (existing) existing.heard_as.push(...heardAs);
  else openCourseSettings.words.push({ word, heard_as: heardAs });

  wordInput.value = "";
  heardInput.value = "";
  heardInput.focus();
  saveCourse();
});

courseSubject.addEventListener("change", () => {
  openCourseSettings.subject = courseSubject.value || null;
  saveCourse();
});

courseBack.addEventListener("click", closeCourse);

// --- speech model: first launch and switching ---

type ModelChoice = "fast" | "accurate";

type ModelStatus = {
  current: ModelChoice | null;
  fast_downloaded: boolean;
  accurate_downloaded: boolean;
  full_speed: boolean;
  // without Pro, Most accurate can't be picked
  pro: boolean;
  free_during_beta: boolean;
  // Pro ended with only its model on this Mac
  needs_fast?: boolean;
};

let modelStatus: ModelStatus | undefined;
let pickedModel: ModelChoice = "accurate";
let downloading = false;
let switching = false;
// the welcome screen picks then downloads. Settings switches when you click a card
let firstLaunchSetup = false;

// the way Finder counts (1 GB = 1,000,000,000 bytes), so sizes here match what you see there
function formatSize(bytes: number) {
  const megabytes = bytes / 1_000_000;
  return megabytes >= 1000 ? `${(megabytes / 1000).toFixed(1)} GB` : `${Math.round(megabytes)} MB`;
}

function isDownloaded(choice: ModelChoice) {
  return choice === "fast" ? modelStatus?.fast_downloaded : modelStatus?.accurate_downloaded;
}

function pickModel(choice: ModelChoice) {
  if (choice === "accurate" && !modelStatus?.pro) choice = "fast";
  pickedModel = choice;
  modelChoices.forEach((button) => {
    const which = button.dataset.choice as ModelChoice;
    button.setAttribute("aria-checked", String(which === choice));
    const state = button.querySelector<HTMLElement>(".model-choice-state")!;
    if (which === modelStatus?.current) state.textContent = "In use";
    else if (isDownloaded(which)) state.textContent = "Downloaded";
    else state.textContent = "";
  });

  // the one you're already using doesn't need a button
  downloadButton.hidden = choice === modelStatus?.current;
  downloadButton.disabled = false;
  downloadButton.textContent = isDownloaded(choice) ? "Use this model" : "Download";
}

async function switchModel(choice: ModelChoice) {
  switching = true;
  setupError.textContent = "";
  try {
    await invoke("use_model", { choice });
    await refreshModelStatus();
  } catch (error) {
    setupError.textContent = String(error);
  } finally {
    switching = false;
    pickModel(modelStatus?.current ?? choice);
  }
}

function showSetup(firstLaunch: boolean) {
  // from Flashcards, Settings would show under the Flashcards tab
  if (page === "cards") setPage("lectures");
  coursePage.hidden = true;
  setup.hidden = false;
  recorder.hidden = true;
  playback.hidden = true;
  firstLaunchSetup = firstLaunch;
  // the logo is for the welcome, Settings fits without scrolling without it
  setup.classList.toggle("settings", !firstLaunch);
  setupTitle.textContent = firstLaunch ? "Welcome to Lecture" : "Settings";
  // the welcome words only make sense the first time
  setupText.textContent = firstLaunch ? WELCOME_TEXT : "The speech model turns what's said into text, right on your Mac.";
  setupBackButton.hidden = firstLaunch;
  // a choice for later, not something to decide while setting up for the first time
  fullSpeed.hidden = firstLaunch;
  about.hidden = firstLaunch;
  about.open = false;
  showVersion();
  showLanguageModel(firstLaunch);
  fullSpeedBox.checked = modelStatus?.full_speed ?? false;
  if (!firstLaunch) showSmallerRecordings();
  showWhatsPro();
  showProCard();
  setupError.textContent = "";
  pickModel(modelStatus?.current ?? (modelStatus?.pro ? "accurate" : "fast"));
}

// --- about: the version (so beta testers can say which build they're on) and the licenses ---
const about = document.querySelector<HTMLDetailsElement>("#about")!;
const aboutVersion = document.querySelector<HTMLElement>("#about-version")!;
const aboutLicenses = document.querySelector<HTMLElement>("#about-licenses")!;
aboutLicenses.textContent = notices;

// the full list is about 700 KB, so it's only loaded (as its own file) the first time it's opened
const everyLibrary = document.querySelector<HTMLDetailsElement>("#about-every-library")!;
everyLibrary.addEventListener("toggle", async () => {
  const text = document.querySelector<HTMLElement>("#about-every-library-text")!;
  if (!everyLibrary.open || text.textContent) return;
  text.textContent = "Loading…";
  try {
    text.textContent = (await import("./third-party-licenses.txt?raw")).default;
  } catch {
    text.textContent = "The list didn't load. It's in Lecture's source code too, as src/third-party-licenses.txt.";
  }
});

async function showVersion() {
  let version = "";
  try {
    version = await getVersion();
  } catch {
    // still worth showing who made it
  }
  const pro = modelStatus?.pro ? " with Lecture Pro" : "";
  aboutVersion.textContent = `Lecture${version ? ` ${version}` : ""}${pro}, made by Emberline Softworks`;
}

const accurateChoice = document.querySelector<HTMLButtonElement>('.model-choice[data-choice="accurate"]')!;
const accurateSize = document.querySelector<HTMLElement>("#accurate-size")!;

// greys out the Pro things in the free version
function showWhatsPro() {
  const pro = modelStatus?.pro ?? false;
  accurateChoice.disabled = !pro;
  accurateSize.textContent = modelStatus?.free_during_beta ? "1.6 GB, free during the beta" : "1.6 GB";
}

// the Lecture Pro card in Settings: which plan you have, and the way to the others
const proLicenseNote = document.querySelector<HTMLElement>("#pro-license-note")!;
const proLicenseButton = document.querySelector<HTMLButtonElement>("#pro-license")!;

function showProCard() {
  proLicenseNote.textContent = planWords() || "Notes, flashcards, practice tests, Review and the most accurate speech model.";
  proLicenseButton.textContent = proStatus?.on || modelStatus?.pro ? "Plans" : "Get Pro";
}

// where you stand, in a sentence. empty if you've never had Pro
function planWords() {
  if (proStatus?.why === "beta" || (!proStatus && modelStatus?.free_during_beta)) return "Free for everyone during the beta. Plans start with 1.0.";
  if (!proStatus) return "";
  const { why, plan, ends, until, free_left } = proStatus;
  if (why === "forever") return "Yours forever, with every Lecture update.";
  if (why === "pass" && plan && ends) return `Your ${PLAN_NAMES[plan]} pass runs until ${dayWords(ends)}.`;
  if (why === "grace" && plan && until) return `Your ${PLAN_NAMES[plan]} pass ended. Pro keeps working until ${dayWords(until)}.`;
  if (why === "ended") return "Your Pro pass ended. Everything it made is still here.";
  return free_left > 0 ? `Try it free on ${countOf(free_left, "lecture")}, right from the lecture.` : "";
}

document.querySelector("#sample-lecture")!.addEventListener("click", notReadyYet);

// --- Smaller recordings: classes older than two weeks kept as AAC. the app does it in the
// background, a class at a time, never during class or while a file transcribes ---

type SmallerStatus = { on: boolean; can: boolean; smaller: number; waiting: number; saved_bytes: number };
const smallerSwitch = document.querySelector<HTMLButtonElement>("#smaller-recordings")!;
const smallerNote = document.querySelector<HTMLElement>("#smaller-note")!;
let smallerShown = 0;

function sizeWords(bytes: number) {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  return `${Math.max(1, Math.round(bytes / 1e6))} MB`;
}

async function showSmallerRecordings() {
  const showing = ++smallerShown;
  let status: SmallerStatus;
  try {
    status = await invoke<SmallerStatus>("smaller_recordings_status");
  } catch {
    smallerNote.hidden = true;
    return;
  }
  if (showing !== smallerShown) return;
  smallerSwitch.setAttribute("aria-checked", String(status.on));
  smallerSwitch.disabled = !status.can;
  const parts: string[] = [];
  if (!status.can) parts.push("Only on a Mac for now.");
  if (status.smaller > 0) parts.push(`${status.smaller === 1 ? "1 class" : `${status.smaller} classes`} kept smaller, ${sizeWords(status.saved_bytes)} saved.`);
  if (status.on && status.waiting > 0) parts.push(`${status.waiting === 1 ? "1 more is" : `${status.waiting} more are`} waiting, it does them when your Mac is free.`);
  if (!status.on && status.smaller > 0) parts.push("Turning it off keeps new classes full size, the ones already smaller stay that way.");
  smallerNote.textContent = parts.join(" ");
  smallerNote.hidden = parts.length === 0;
}

smallerSwitch.addEventListener("click", async () => {
  const on = smallerSwitch.getAttribute("aria-checked") !== "true";
  smallerSwitch.setAttribute("aria-checked", String(on));
  try {
    await invoke("set_smaller_recordings", { on });
  } catch (error) {
    smallerSwitch.setAttribute("aria-checked", String(!on));
    setupError.textContent = String(error);
  }
  showSmallerRecordings();
});

// one more class made smaller: the note in Settings counts it, and a lecture list showing
// its length stays right
listen<string>("recording-smaller", () => {
  if (!setup.hidden) showSmallerRecordings();
});
proLicenseButton.addEventListener("click", () => openPro());

function hideSetup() {
  setup.hidden = true;
  recorder.hidden = false;
  playback.hidden = segments.length === 0;
}

async function refreshModelStatus() {
  modelStatus = await invoke<ModelStatus>("model_status");
  const current = modelStatus.current;
  modelButton.hidden = current === null;
  return modelStatus;
}

modelChoices.forEach((button) => {
  button.addEventListener("click", () => {
    if (downloading || switching) return;
    const choice = button.dataset.choice as ModelChoice;
    pickModel(choice);
    // in Settings one that's already on the Mac switches right away. one that isn't waits for
    // Download, a 1.6 GB download shouldn't start from a stray click
    if (!firstLaunchSetup && choice !== modelStatus?.current && isDownloaded(choice)) switchModel(choice);
  });
});

listen<[number, number]>("download-progress", (event) => {
  const [done, total] = event.payload;
  if (total > 0) {
    downloadAmount.textContent = `${formatSize(done)} of ${formatSize(total)}`;
    downloadFill.style.width = `${Math.min(100, (done / total) * 100)}%`;
  } else {
    downloadAmount.textContent = formatSize(done);
  }
});

downloadButton.addEventListener("click", async () => {
  setupError.textContent = "";

  // already downloaded (Lecture reinstalled, say), just switch to it
  if (isDownloaded(pickedModel)) {
    await switchModel(pickedModel);
    if (firstLaunchSetup && modelStatus?.current) hideSetup();
    return;
  }

  downloading = true;
  downloadButton.disabled = true;
  setupBackButton.disabled = true;
  downloadButton.textContent = "Downloading...";
  downloadProgress.hidden = false;
  downloadAmount.textContent = "";
  downloadFill.style.width = "0%";

  try {
    await invoke("download_model", { choice: pickedModel });
    await refreshModelStatus();
    if (firstLaunchSetup) {
      hideSetup();
      statusText.textContent = "All set. Press Record when class starts.";
    } else {
      // stay in Settings, the card now says In use
      pickModel(modelStatus?.current ?? pickedModel);
    }
  } catch (error) {
    setupError.textContent = String(error);
    downloadButton.disabled = false;
    downloadButton.textContent = "Try again";
  } finally {
    downloading = false;
    setupBackButton.disabled = false;
    downloadProgress.hidden = true;
  }
});

setupBackButton.addEventListener("click", hideSetup);

modelButton.addEventListener("click", () => {
  if (recordButton.classList.contains("recording")) return;
  showSetup(false);
});
// the gear stays lit while Settings is open
new MutationObserver(() => modelButton.classList.toggle("on", !setup.hidden)).observe(setup, {
  attributes: true,
  attributeFilter: ["hidden"],
});

refreshModelStatus()
  .then((status) => {
    getFastIfNeeded();
    if (status.current === null) {
      showSetup(true);
      // brand new here, so nothing is news
      newsIsSeen();
      return;
    }
    // after the note about a pass, if there is one
    setTimeout(tellNews, 2500);
    recovering = recoverLeftovers().finally(() => (recovering = null));
  })
  .catch((error) => (statusText.textContent = String(error)));

// --- a class the app quit or crashed during: its sound is all there, it just never got a
// transcript (rust fixes up the file first). transcribed when Lecture opens, so nothing is lost ---

type Leftover = { path: string; length_ms: number };
let recovering: Promise<void> | null = null;
let stopRecovering = false;

async function recoverLeftovers() {
  let leftovers: Leftover[];
  try {
    leftovers = await invoke<Leftover[]>("leftover_recordings");
  } catch {
    return;
  }
  let recovered = 0;
  for (const leftover of leftovers) {
    // Record was pressed (it cancels this), or an import started. the rest wait for next time
    if (stopRecovering || importing || recordButton.classList.contains("recording")) break;
    try {
      await transcribe(leftover.path, [], leftover.length_ms);
      recovered++;
    } catch {
      // cancelled or failed: still there, so it's tried again next time
    } finally {
      await doneWith(leftover.path);
    }
  }
  stopRecovering = false;
  if (recovered > 0) {
    await refreshLectureList();
    statusText.textContent =
      recovered === 1
        ? "Lecture closed during a recording last time. It's saved and transcribed now"
        : `Lecture closed during recordings last time. ${recovered} are saved and transcribed now`;
  }
}

// the window stays hidden until the list is drawn, so it never opens as an empty grey box.
// lib.rs shows it anyway after a few seconds if this never gets there
refreshLectureList()
  .catch((error) => (statusText.textContent = String(error)))
  .finally(() => requestAnimationFrame(() => invoke("window_ready").catch(() => {})));

// --- the course page's Exams tab: your exam dates, and what was said about each exam ---

const tabWords = document.querySelector<HTMLButtonElement>("#tab-words")!;
const tabExams = document.querySelector<HTMLButtonElement>("#tab-exams")!;
const courseWordsTab = document.querySelector<HTMLElement>("#course-words")!;
const courseExamsTab = document.querySelector<HTMLElement>("#course-exams")!;
const examForm = document.querySelector<HTMLFormElement>("#exam-form")!;
const examNameInput = document.querySelector<HTMLInputElement>("#exam-name")!;
const examDateInput = document.querySelector<HTMLInputElement>("#exam-date")!;
const examDates = document.querySelector<HTMLUListElement>("#exam-dates")!;
const examGroups = document.querySelector<HTMLElement>("#exam-groups")!;

type CourseNote = {
  path: string;
  recorded_at: number;
  line: number;
  start_ms: number;
  said: string;
  not_on_exam: boolean;
  on_exam: boolean;
  date: boolean;
  material: boolean;
  chosen: boolean;
};
type ExamGroup = { name: string; date: string | null; past: boolean; notes: CourseNote[] };

function showCourseTab(exams: boolean) {
  courseWordsTab.hidden = exams;
  courseExamsTab.hidden = !exams;
  tabWords.classList.toggle("on", !exams);
  tabExams.classList.toggle("on", exams);
  tabWords.setAttribute("aria-selected", String(!exams));
  tabExams.setAttribute("aria-selected", String(exams));
  // "give the exam a name and a date" goes right under the boxes it's about. at the bottom of
  // the page, under every exam note, nobody saw it (Dec 6)
  (exams ? examForm : wordForm).after(courseStatus);
  courseStatus.textContent = "";
}
showCourseTab(!courseExamsTab.hidden);

tabWords.addEventListener("click", () => showCourseTab(false));
tabExams.addEventListener("click", () => showCourseTab(true));

// "2026-12-01" as "Tue, Dec 1"
function formatExamDate(date: string) {
  const [year, month, day] = date.split("-").map(Number);
  return new Date(year, month - 1, day).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
}

function todayString() {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function drawExamDates() {
  const exams = openCourseSettings.exams ?? [];
  examDates.replaceChildren(
    ...exams.map((exam, index) => {
      const item = document.createElement("li");
      const name = document.createElement("span");
      name.className = "exam-date-name";
      name.textContent = exam.name;
      const when = document.createElement("span");
      when.className = "exam-date-when";
      when.textContent = formatExamDate(exam.date);
      const edit = document.createElement("button");
      edit.type = "button";
      edit.className = "text-button";
      edit.textContent = "Edit";
      edit.addEventListener("click", () => editExam(item, exam));
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "text-button";
      remove.textContent = "Remove";
      remove.addEventListener("click", () => {
        openCourseSettings.exams = exams.filter((_, other) => other !== index);
        saveCourse();
      });
      item.append(name, when, edit, remove);
      return item;
    }),
  );
}

// the professor moved the exam, or you named it wrong. notes you put under it stay with it
function editExam(item: HTMLLIElement, exam: CourseExam) {
  const form = document.createElement("form");
  form.className = "exam-edit";
  const name = document.createElement("input");
  name.type = "text";
  plainTyping(name);
  name.value = exam.name;
  name.setAttribute("aria-label", "Exam");
  const date = document.createElement("input");
  date.type = "date";
  date.value = exam.date;
  date.setAttribute("aria-label", "Date");
  const save = document.createElement("button");
  save.type = "submit";
  save.className = "text-button";
  save.textContent = "Save";
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = "text-button";
  cancel.textContent = "Cancel";
  cancel.addEventListener("click", drawExamDates);
  form.append(name, date, save, cancel);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!name.value.trim() || !date.value) {
      courseStatus.textContent = "Give the exam a name and a date";
      return;
    }
    try {
      await invoke("rename_exam", { folder: openCourseName, old: exam.name, name: name.value.trim(), date: date.value });
      courseStatus.textContent = "";
      reloadCourse();
    } catch (error) {
      courseStatus.textContent = String(error);
    }
  });
  item.replaceChildren(form);
  name.focus();
}

// the red outline from a missing name or date goes once you fill it in
for (const input of [examNameInput, examDateInput]) {
  input.addEventListener("input", () => input.classList.remove("needs-this"));
}

// a note waiting for the exam being added from its menu (New exam…)
let pendingExamMove: { path: string; atMs: number } | null = null;

examForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const name = examNameInput.value.trim();
  const date = examDateInput.value;
  if (!name || !date) {
    courseStatus.textContent = !name ? "Give the exam a name" : "Pick the exam's date";
    // the empty date box shows a grey date that looks filled in, so point right at it
    const missing = !name ? examNameInput : examDateInput;
    missing.classList.add("needs-this");
    missing.focus();
    return;
  }
  // two exams with one name would be one group, and moving notes between them couldn't work
  if ((openCourseSettings.exams ?? []).some((exam) => exam.name.toLowerCase() === name.toLowerCase())) {
    courseStatus.textContent = `There's already an exam called ${name}`;
    return;
  }
  openCourseSettings.exams = [...(openCourseSettings.exams ?? []), { name, date }];
  examNameInput.value = "";
  examDateInput.value = "";
  const waiting = pendingExamMove;
  pendingExamMove = null;
  const saved = await saveCourse();
  // only once the exam is really saved, or the note would be put under one that isn't there
  if (saved && waiting && openCourseSettings.exams?.some((exam) => exam.name === name)) {
    try {
      await invoke("choose_exam", { path: waiting.path, atMs: waiting.atMs, exam: name, added: false, clear: false });
      reloadCourse();
    } catch (error) {
      courseStatus.textContent = String(error);
    }
  }
  examNameInput.focus();
});

// after a choice is saved straight to the course file, read it back so saving
// something else on this page doesn't write over it
async function reloadCourse() {
  try {
    openCourseSettings = await invoke<Course>("course_settings", { folder: openCourseName });
    drawExamDates();
    loadCourseExams();
  } catch (error) {
    courseStatus.textContent = String(error);
  }
}

async function loadCourseExams() {
  const folder = openCourseName;
  try {
    const groups = await invoke<ExamGroup[]>("course_exam_notes", {
      folder,
      today: todayString(),
      minutesBehindUtc: new Date().getTimezoneOffset(),
    });
    if (folder === openCourseName) drawExamGroups(groups);
  } catch (error) {
    examGroups.textContent = String(error);
  }
}

function drawExamGroups(groups: ExamGroup[]) {
  if (groups.every((group) => group.notes.length === 0)) {
    const empty = document.createElement("p");
    empty.className = "course-tip";
    empty.textContent = "Nothing about exams yet. When your professor talks about an exam, it shows up here.";
    examGroups.replaceChildren(empty);
    return;
  }
  examGroups.replaceChildren(
    ...groups.map((group) => {
      // ones that already happened start folded closed
      const section = document.createElement("details");
      section.className = "exam-group";
      section.open = !group.past;
      const summary = document.createElement("summary");
      const name = document.createElement("span");
      name.className = "exam-group-name";
      name.textContent = group.name;
      summary.append(name);
      if (group.date) {
        const when = document.createElement("span");
        when.className = "exam-group-when";
        when.textContent = formatExamDate(group.date);
        summary.append(when);
      }
      const count = document.createElement("span");
      count.className = "exam-notes-count";
      count.textContent = String(group.notes.length);
      summary.append(count);

      const list = document.createElement("ol");
      list.className = "exam-notes-list";
      for (const note of group.notes) {
        const item = document.createElement("li");
        const button = document.createElement("button");
        button.type = "button";
        const time = document.createElement("time");
        time.className = "exam-note-when";
        // the lecture's day, then how far into it (41:27 isn't a clock time)
        const day = document.createElement("span");
        const recorded = new Date(note.recorded_at * 1000);
        day.textContent = recorded.toLocaleDateString(undefined, {
          weekday: "short",
          month: "short",
          day: "numeric",
          ...(recorded.getFullYear() !== new Date().getFullYear() ? { year: "numeric" } : {}),
        });
        const into = document.createElement("span");
        into.className = "exam-note-into";
        into.textContent = `${formatTime(note.start_ms)} in`;
        time.append(day, into);
        const said = document.createElement("span");
        said.className = "exam-note-text";
        said.textContent = note.said;
        const tags = examTags(note);
        button.append(time, ...(tags ? [tags] : []), said);
        button.addEventListener("click", () => openFromList(note.path, note.line));
        const startNewExam = () => {
          // the note waits for the exam you're about to add
          pendingExamMove = { path: note.path, atMs: note.start_ms };
          examNameInput.focus();
          examForm.scrollIntoView({ block: "nearest", behavior: "smooth" });
          courseStatus.textContent = "Name the exam and pick its date, then press Add. That note goes under it";
        };
        // groups the professor named ("Test 4") are as good a place as the ones you added
        const known = [...(openCourseSettings.exams ?? []).map((exam) => exam.name), ...groups.map((other) => other.name)];
        item.append(button, moveMenu(note.path, note.start_ms, group.name, note.chosen, known, reloadCourse, startNewExam));
        list.append(item);
      }
      section.append(summary, list);
      return section;
    }),
  );
}

// --- drop a video or audio file on the window to make it a lecture ---
// the sound is read out of it (importer.rs), saved like a recording, then transcribed as usual.
// the file you dropped is never changed. (a Pro feature once there's a Pro)

type ImportedLecture = { path: string; title: string; length_ms: number };

const dropOverlay = document.querySelector<HTMLElement>("#drop-overlay")!;
const dropTitle = document.querySelector<HTMLElement>("#drop-title")!;
const dropWhere = document.querySelector<HTMLElement>("#drop-where")!;
const dropHint = document.querySelector<HTMLElement>("#drop-hint")!;
let importing = false;

// why a drop can't happen right now, if it can't
function whyNotImport() {
  if (recordButton.classList.contains("recording")) return "Stop recording to add a video";
  if (importing) return "Still adding the last files";
  if (transcribingLabel) return "Wait for the transcription to finish";
  return null;
}

// a drop of only PDFs is slides for the open lecture, anything else is lectures to import
const isPdf = (file: string) => file.toLowerCase().endsWith(".pdf");
let droppingSlides = false;
// highlighted text dragged across the window comes through with no files. that isn't for Lecture
let droppingFiles = false;

// files dropped on a course or folder in the list go into it. undefined: not over the list,
// so they go where Save to says. "" is the main list (Lectures)
let dropInto: string | undefined;

// on a Mac the drop position comes in the window's points, the same units as the page, even
// though Tauri calls it physical (wry passes macOS's draggingLocation through as is). dividing it
// by the screen's scale put the spot at half the height on a Retina screen, so a file had to be
// dropped well below a folder to land in it. Windows should send real pixels, still to be
// checked when there's a Windows build
const onMac = navigator.userAgent.includes("Mac");

function placeUnderDrop(position: { x: number; y: number }): string | undefined {
  // read each time: the window can move to a screen with a different scale
  const scale = onMac ? 1 : window.devicePixelRatio || 1;
  const under = document.elementFromPoint(position.x / scale, position.y / scale) as HTMLElement | null;
  if (!under?.closest("#lecture-list")) return undefined;
  return folderUnder(under, position.y / scale)?.dataset.folder ?? "";
}

// the course or folder under the mouse. the few pixels between a unit's sections belong to the
// unit, so a drop meant for 7.4 that landed in the gap above it went into Unit 7. in a gap, the
// nearest section wins
function folderUnder(under: HTMLElement, y: number) {
  const folder = under.closest<HTMLElement>(".folder");
  if (!folder || under.closest(".folder-header, .lecture-row")) return folder;
  let nearest: HTMLElement | null = null;
  let nearestGap = 12;
  for (const inner of folder.querySelectorAll<HTMLElement>(":scope > .folder-lectures > .folder")) {
    const box = inner.querySelector(":scope > .folder-header")!.getBoundingClientRect();
    const gap = y < box.top ? box.top - y : y > box.bottom ? y - box.bottom : 0;
    if (gap < nearestGap) {
      nearest = inner;
      nearestGap = gap;
    }
  }
  return nearest ?? folder;
}

function showDropPlace(position: { x: number; y: number }) {
  dropInto = placeUnderDrop(position);
  const place = dropInto ?? recordInto.value;
  showFolderTarget(dropInto ?? null);
  dropWhere.textContent = `Saves to ${place ? place.split("/").pop() : "Lectures"}`;
  // nothing says the list takes drops, so say it until they're over it
  const listShowing = places.length > 0 && !layout.classList.contains("collapsed");
  dropHint.textContent = listShowing && dropInto === undefined ? "Or drop it on a course or folder on the left" : "";
}

// while files are dragged in to add, the list stays bright above the dimmed window, so its
// courses and folders look like places to drop
function showDropping(on: boolean) {
  document.body.classList.toggle("dropping-files", on);
  if (!on) {
    dropHint.textContent = "";
    showFolderTarget(null);
  }
}

getCurrentWebview().onDragDropEvent((event) => {
  const drop = event.payload;
  if (drop.type === "over") {
    if (droppingFiles && !droppingSlides && !dropOverlay.classList.contains("blocked")) showDropPlace(drop.position);
    return;
  }
  if (drop.type === "enter") {
    droppingFiles = drop.paths.length > 0;
    if (!droppingFiles) return;
    // a slide open big would hide the drop message
    closeFullSlide();
    droppingSlides = drop.paths.length > 0 && drop.paths.every(isPdf);
    if (droppingSlides) {
      const open = currentPath && !playback.hidden;
      dropTitle.textContent = open ? "Drop to add these slides" : "Open a lecture to add its slides";
      dropWhere.textContent = open ? `To ${lectureTitle.textContent || "this lecture"}` : "";
      dropOverlay.classList.toggle("blocked", !open);
      dropOverlay.hidden = false;
      return;
    }
    const blocked = whyNotImport();
    dropTitle.textContent = blocked ?? "Drop to add as a lecture";
    dropWhere.textContent = "";
    dropHint.textContent = "";
    dropOverlay.classList.toggle("blocked", blocked !== null);
    dropOverlay.hidden = false;
    if (!blocked) {
      showDropping(true);
      showDropPlace(drop.position);
    }
  } else if (drop.type === "leave") {
    dropOverlay.hidden = true;
    showDropping(false);
  } else if (drop.type === "drop") {
    dropOverlay.hidden = true;
    showDropping(false);
    if (!droppingFiles || drop.paths.length === 0) return;
    if (droppingSlides) {
      if (currentPath && !playback.hidden) attachDroppedSlides(drop.paths[0]);
      return;
    }
    const into = placeUnderDrop(drop.position) ?? recordInto.value;
    importFiles(drop.paths, into || null);
  }
});

// the same as dropping files on the window, for anyone who doesn't know you can.
// they go where Save to says
let picking = false;
importButton.addEventListener("click", async () => {
  const blocked = whyNotImport();
  if (blocked) {
    statusText.textContent = blocked;
    return;
  }
  // a double click would open a second Open window behind the first
  if (picking) return;
  picking = true;
  try {
    const paths = await invoke<string[]>("pick_recordings");
    importFiles(paths, recordInto.value || null);
  } finally {
    picking = false;
  }
});

// --- dropping a file you already imported: open the one you have, add it again, or skip ---

type DuplicateChoice = "open" | "again" | "skip";

const duplicateDialog = document.querySelector<HTMLDialogElement>("#duplicate-dialog")!;
const duplicateTitle = document.querySelector<HTMLElement>("#duplicate-title")!;
const duplicateDetail = document.querySelector<HTMLElement>("#duplicate-detail")!;
const duplicateRest = document.querySelector<HTMLElement>("#duplicate-rest")!;
const duplicateRestBox = document.querySelector<HTMLInputElement>("#duplicate-rest-box")!;

function askAboutDuplicate(have: LectureSummary, moreToGo: boolean) {
  const name = have.title ?? formatDate(have.recorded_at);
  duplicateTitle.textContent = "You already have this recording";
  duplicateDetail.textContent = `It's "${name}" in ${have.folder ? have.folder.split("/").pop() : "Lectures"}. Open it to keep your fixes and notes, or add it again to have two.`;
  duplicateRest.hidden = !moreToGo;
  duplicateRestBox.checked = false;

  return new Promise<{ choice: DuplicateChoice; forTheRest: boolean }>((resolve) => {
    const answer = (choice: DuplicateChoice) => {
      duplicateDialog.removeEventListener("click", clicked);
      duplicateDialog.removeEventListener("cancel", cancelled);
      duplicateDialog.close();
      resolve({ choice, forTheRest: moreToGo && duplicateRestBox.checked });
    };
    const clicked = (event: Event) => {
      const choice = (event.target as HTMLElement).closest<HTMLButtonElement>("button")?.dataset.choice;
      if (choice) answer(choice as DuplicateChoice);
    };
    // Escape means skip
    const cancelled = (event: Event) => {
      event.preventDefault();
      answer("skip");
    };
    duplicateDialog.addEventListener("click", clicked);
    duplicateDialog.addEventListener("cancel", cancelled);
    duplicateDialog.showModal();
    duplicateDialog.querySelector<HTMLButtonElement>('[data-choice="open"]')!.focus();
  });
}

async function importFiles(paths: string[], folder: string | null) {
  const blocked = whyNotImport();
  if (blocked) {
    statusText.textContent = blocked;
    return;
  }
  if (paths.length === 0) return;
  importing = true;
  recordButton.disabled = true;
  importButton.disabled = true;
  retranscribeButton.disabled = true;
  // your pick was used, so Save to goes back to following what you open
  saveToPickedByHand = false;
  const failed: string[] = [];
  let last: ImportedLecture | null = null;
  let added = 0;
  let skipped = 0;
  let openInstead: string | null = null;
  // "do this for the rest"
  let sameForTheRest: DuplicateChoice | null = null;

  for (const [index, source] of paths.entries()) {
    const name = source.split("/").pop() ?? source;
    const count = paths.length > 1 ? ` (${index + 1} of ${paths.length})` : "";
    try {
      const have = await invoke<LectureSummary | null>("already_imported", { source });
      if (have) {
        let choice: DuplicateChoice | null = sameForTheRest;
        if (!choice) {
          const answer = await askAboutDuplicate(have, index < paths.length - 1);
          choice = answer.choice;
          if (answer.forTheRest) sameForTheRest = choice;
        }
        if (choice === "open") {
          openInstead = have.path;
          skipped++;
          continue;
        }
        if (choice === "skip") {
          skipped++;
          continue;
        }
      }
    } catch {
      // couldn't check, so just add it
    }
    statusText.textContent = `Reading the sound from ${name}${count}`;
    try {
      const imported = await invoke<ImportedLecture>("import_media", { source, folder });
      await refreshLectureList();
      // the usual transcribing, with the progress bar, then it's named after the file.
      // a move asked for meanwhile happens after both
      let transcribed = false;
      try {
        await transcribe(imported.path, [], imported.length_ms);
        transcribed = true;
        await invoke("rename_lecture", { path: imported.path, title: imported.title });
      } finally {
        imported.path = await doneWith(imported.path);
        // cancelled or failed: without a transcript it would never show up, just take up room
        // (and come back to life as a leftover the next time Lecture opens). your file is untouched
        if (!transcribed) await invoke("delete_lecture", { path: imported.path }).catch(() => {});
      }
      last = imported;
      added++;
    } catch (error) {
      // most errors already name the file
      const message = String(error);
      failed.push(message.includes(name) ? message : `${name}: ${message}`);
    }
  }

  importing = false;
  recordButton.disabled = false;
  importButton.disabled = false;
  retranscribeButton.disabled = false;
  await refreshLectureList();
  // the last one added, or the one you chose to open instead
  const toOpen = last?.path ?? openInstead;
  if (toOpen) await openFromList(toOpen);
  if (failed.length > 0) {
    statusText.textContent = failed.join(". ");
  } else if (added === 0) {
    statusText.textContent = "";
  } else {
    const skippedNote = skipped > 0 ? `, skipped ${skipped} you already had` : "";
    statusText.textContent = (added === 1 ? "Added and transcribed" : `Added and transcribed ${added} files`) + skippedNote;
  }
}

// --- full speed: imports and Transcribe again without the cooling breaks ---

const fullSpeed = document.querySelector<HTMLElement>("#full-speed")!;
const fullSpeedBox = document.querySelector<HTMLInputElement>("#full-speed-box")!;

fullSpeedBox.addEventListener("change", async () => {
  const on = fullSpeedBox.checked;
  try {
    await invoke("set_full_speed", { on });
    if (modelStatus) modelStatus.full_speed = on;
    setupError.textContent = "";
  } catch (error) {
    fullSpeedBox.checked = !on;
    setupError.textContent = String(error);
  }
});


// --- Practice tests (Pro). Pro writes each lecture's questions once, after its notes and
// flashcards (or when you ask here), so making a test is instant. pick what to cover, answer one
// question at a time, then see how it went. it's all in memory while you take it: "Hear it"
// opens the lecture, and coming back to Practice tests picks up where you were ---

type TestCover = "exam" | "one";
type TestKind = "choice" | "truefalse" | "short";
type TestQuestion = {
  path: string;
  kind: TestKind;
  question: string;
  choices: string[];
  answer: string;
  why: string | null;
  at: number | null;
  first: boolean;
  check?: string | null;
  checked?: Checked | null;
};
// picked: the choice, "true"/"false", or null. right: null until checked, skipped stays null.
// a short answer is typed in words or in the math box (math, as LaTeX). both are kept, and the
// one showing when you check is your answer
type TestAnswer = {
  picked: string | null;
  typed: string;
  math: string;
  usingMath: boolean;
  checked: boolean;
  right: boolean | null;
  skipped: boolean;
  // a short answer the calculator could compare with the key: "same" marks it right by
  // itself, "different" says so next to I got it (you still decide)
  matched?: "same" | "different";
  // right, but the + C is missing
  noConstant?: boolean;
};

// the math box loads the first time a test needs it (mathpad.ts)
let mathpad: typeof import("./mathpad") | null = null;
let loadingMathpad: Promise<void> | null = null;
// it couldn't load: answers go in words, the way they did before
let mathpadBroken = false;
function loadMathpad() {
  loadingMathpad ??= import("./mathpad")
    .then((loaded) => {
      mathpad = loaded;
    })
    .catch(() => {
      mathpadBroken = true;
    });
  return loadingMathpad;
}

// an answer that's math more than words, like $\frac{9}{2}$ or 2x + 1, starts in the math box
function looksLikeMath(answer: string) {
  const words = answer.replace(/\$[^$]*\$/g, " ").replace(/\(\d+:\d{2}\)/g, " ");
  const realWords = words.split(/\s+/).filter((word) => /[a-z]{3,}/i.test(word));
  if (/\$[^$]+\$/.test(answer)) return realWords.length <= 2;
  return realWords.length === 0 && /\d/.test(words) && /^[\d\s.,+\-*/^()=<>a-z]+$/i.test(words.trim());
}

function freshAnswers(questions: TestQuestion[]): TestAnswer[] {
  return questions.map((question) => ({
    picked: null,
    typed: "",
    math: "",
    usingMath: question.kind === "short" && looksLikeMath(question.answer),
    checked: false,
    right: null,
    skipped: false,
  }));
}
type TestRun = {
  // picks which words say right and wrong, so they change from question to question (and
  // test to test) but stay put when the screen redraws
  wordsFrom: number;
  title: string;
  questions: TestQuestion[];
  answers: TestAnswer[];
  at: number;
  // moments the professor talked about the exam, for the tag on a question
  exam: { path: string; at: number }[];
  saved: boolean;
};
type PracticeReady = { path: string; questions: number | null; topics: boolean };

let testCover: TestCover = "exam";
// the lecture for "One lecture"
let testLecture = "";
let testsDrawn = 0;
let testRun: TestRun | null = null;
let showingResults = false;
// the next exam's moments, for asking about them first and the tag
let testExamMoments: { path: string; at: number }[] = [];
let testTitle = "";
// path → questions it has (null: not made yet)
const practiceReady = new Map<string, number | null>();
// path → how far along, or why it's waiting
const practiceMaking = new Map<string, number | string>();
// path → why it couldn't make them
const practiceTrouble = new Map<string, string>();
// Find their topics on Focus topics: path → how far along, or why it's waiting
const topicsMaking = new Map<string, number | string>();

const testSetup = document.querySelector<HTMLElement>("#test-setup")!;
const testRunBox = document.querySelector<HTMLElement>("#test-run")!;
const testResultsBox = document.querySelector<HTMLElement>("#test-results")!;
const testLecturesTitle = document.querySelector<HTMLElement>("#test-lectures-title")!;
const testLectureList = document.querySelector<HTMLElement>("#test-lecture-list")!;
const testCoverButtons = [...document.querySelectorAll<HTMLButtonElement>(".test-cover [data-cover]")];
const testCountButtons = [...document.querySelectorAll<HTMLButtonElement>(".test-count button")];
const testKindBoxes = [...document.querySelectorAll<HTMLInputElement>(".tests-side .test-option:nth-of-type(2) input")];
const testFocusBox = document.querySelector<HTMLInputElement>(".tests-side .test-option:nth-of-type(3) input")!;
const makeTestButton = document.querySelector<HTMLButtonElement>("#make-test")!;
const prepareTestButton = document.querySelector<HTMLButtonElement>("#prepare-test")!;
const testNote = document.querySelector<HTMLElement>("#test-note")!;
const TEST_NOTE = testNote.textContent ?? "";
const TEST_KINDS: TestKind[] = ["choice", "short", "truefalse"];
// "Pick at least one kind of question" goes away once you do
for (const box of testKindBoxes) box.addEventListener("change", () => showTestReadiness());

// the lectures to make a test from, in a box for each section like 7.4 (newest first), for one
// course at a time. a course gets dozens of lectures over a semester, too many for one list
// (Dec 17). what's ticked is kept here, not in the boxes, so closing one doesn't lose anything
type LectureSection = { key: string; title: string; lectures: LectureSummary[] };

// the course the lectures come from ("" for ones that aren't in a course), null to pick one
let testCourse: string | null = null;
const testPicked = new Set<string>();
// the course and kind of test the picks were made for. a different one starts over
let testPicksFor = "";
let testShown: LectureSummary[] = [];
let testSections: LectureSection[] = [];
let testQuickPicks: { button: HTMLButtonElement; paths: () => string[] }[] = [];

const testCourses = document.querySelector<HTMLElement>("#test-courses")!;
const testQuick = document.querySelector<HTMLElement>("#test-quick")!;

// the course folder a lecture is in, or "" if it isn't in one
function courseFolderOf(path: string) {
  const top = placeOfLecture(path)?.split("/")[0];
  return top && places.some((place) => place.course && place.path === top) ? top : "";
}

async function examsIn(course: string): Promise<ExamGroup[]> {
  if (!course) return [];
  try {
    return await invoke<ExamGroup[]>("course_exam_notes", {
      folder: course,
      today: todayString(),
      minutesBehindUtc: new Date().getTimezoneOffset(),
    });
  } catch {
    return [];
  }
}

// "Unit 7 › 7.4", with the folders' own names, leaving out the first `skip` (the course)
function folderTitle(place: string, skip: number) {
  const folders = place.split("/");
  const names: string[] = [];
  for (let depth = skip + 1; depth <= folders.length; depth++) {
    const path = folders.slice(0, depth).join("/");
    names.push(places.find((other) => other.path === path)?.name ?? folders[depth - 1]);
  }
  return names.join(" › ");
}

// lectures newest first, in a box for each folder they're in, newest box first
function lectureSections(lectures: LectureSummary[], course: string): LectureSection[] {
  const sections = new Map<string, LectureSection>();
  for (const lecture of lectures) {
    const place = placeOfLecture(lecture.path) ?? "";
    let section = sections.get(place);
    if (!section) {
      let title: string;
      if (!place) title = "Not in a folder";
      else if (place === course) title = "Not in a section";
      else title = folderTitle(place, course ? 1 : 0);
      section = { key: place, title, lectures: [] };
      sections.set(place, section);
    }
    section.lectures.push(lecture);
  }
  return [...sections.values()];
}

// course: the one to pick lectures from. without it, the course with the next exam
function openTests(cover: TestCover, lecturePath?: string, course: string | null = null) {
  testCover = cover;
  if (lecturePath) {
    testLecture = lecturePath;
    testCourse = courseFolderOf(lecturePath);
  } else if (cover === "exam") {
    testCourse = course;
  }
  // asking for a new test from somewhere else goes to the setup, not the old results
  showingResults = false;
  setPage("tests");
}

for (const button of testCoverButtons) {
  button.addEventListener("click", () => {
    testCover = button.dataset.cover as TestCover;
    drawTests();
  });
}

for (const button of testCountButtons) {
  button.addEventListener("click", () => {
    for (const other of testCountButtons) other.setAttribute("aria-checked", String(other === button));
  });
}

function testLectureRow(lecture: LectureSummary, flags: string) {
  const one = testCover === "one";
  const row = document.createElement("label");
  row.className = "test-lecture";
  row.dataset.path = lecture.path;
  const box = document.createElement("input");
  box.type = one ? "radio" : "checkbox";
  box.name = one ? "test-one" : "";
  box.checked = one ? lecture.path === testLecture : testPicked.has(lecture.path);
  box.addEventListener("change", () => {
    if (one) testLecture = lecture.path;
    else if (box.checked) testPicked.add(lecture.path);
    else testPicked.delete(lecture.path);
    showTestReadiness();
  });
  const words = document.createElement("span");
  words.className = "test-lecture-words";
  words.append(makeText("span", "test-lecture-name", lectureName(lecture)), makeText("span", "test-lecture-where", shortDate(lecture)));
  row.append(box, words);
  if (flags) row.append(makeText("span", "test-lecture-flags", flags));
  row.append(makeText("span", "test-lecture-ready", ""));
  return row;
}

async function drawTests(): Promise<void> {
  const drawing = ++testsDrawn;
  testSetup.hidden = Boolean(testRun) || showingResults;
  testRunBox.hidden = !testRun || showingResults;
  testResultsBox.hidden = !showingResults;
  if (showingResults) {
    drawTestResults();
    return;
  }
  if (testRun) {
    drawTestRun();
    return;
  }

  for (const button of testCoverButtons) button.setAttribute("aria-checked", String(button.dataset.cover === testCover));
  const newest = newestFirst();
  testExamMoments = [];
  testTitle = "";

  if (newest.length === 0) {
    testCourses.hidden = true;
    testQuick.replaceChildren();
    testShown = [];
    testSections = [];
    testLecturesTitle.textContent = "Your lectures";
    testLectureList.replaceChildren(makeText("p", "test-empty", "Record a lecture first. Practice tests are made from what was said in class."));
    showTestReadiness();
    return;
  }

  // the courses that have lectures, and "Not in a course" if some aren't in one
  const courses = places.filter((place) => place.course && newest.some((lecture) => courseFolderOf(lecture.path) === place.path));
  const choices = [...courses.map((course) => ({ path: course.path, name: course.name }))];
  if (newest.some((lecture) => courseFolderOf(lecture.path) === "")) choices.push({ path: "", name: "Not in a course" });
  if (testCourse === null || !choices.some((choice) => choice.path === testCourse)) {
    const next = testCover === "exam" ? await findNextExam() : null;
    if (drawing !== testsDrawn) return;
    const fromLecture = currentPath ? courseFolderOf(currentPath) : null;
    testCourse = next?.course.path ?? (choices.some((choice) => choice.path === fromLecture) ? fromLecture : null) ?? choices[0].path;
  }
  const course = testCourse ?? "";
  const courseName = choices.find((choice) => choice.path === course)?.name ?? "";
  testCourses.hidden = choices.length < 2;
  testCourses.replaceChildren(
    ...choices.map((choice) => {
      const chip = makeButton(choice.name, "deck-chip", () => {
        if (testCourse === choice.path) return;
        testCourse = choice.path;
        drawTests();
      });
      chip.setAttribute("aria-pressed", String(choice.path === course));
      return chip;
    }),
  );

  const shown = newest.filter((lecture) => courseFolderOf(lecture.path) === course);
  const exams = await examsIn(course);
  if (drawing !== testsDrawn || page !== "tests") return;
  testShown = shown;
  testSections = lectureSections(shown, course);

  const next = exams.filter((group) => !group.past && group.date).sort((a, b) => (a.date ?? "").localeCompare(b.date ?? ""))[0];
  const lastExam = exams
    .filter((group) => group.past && group.date)
    .map((group) => group.date!)
    .sort()
    .pop();
  const since = lastExam ? new Date(`${lastExam}T23:59:59`).getTime() / 1000 : 0;
  const twoWeeksAgo = Date.now() / 1000 - 14 * 24 * 60 * 60;
  const pastTwoWeeks = () => {
    const recent = shown.filter((lecture) => lecture.recorded_at > twoWeeksAgo).map((lecture) => lecture.path);
    return recent.length > 0 ? recent : shown.slice(0, 1).map((lecture) => lecture.path);
  };
  const sinceLastExam = () => shown.filter((lecture) => lecture.recorded_at > since).map((lecture) => lecture.path);

  if (testCover === "one") {
    // the lecture you came from, or the newest one
    if (!shown.some((lecture) => lecture.path === testLecture)) {
      testLecture = shown.find((lecture) => lecture.path === currentPath)?.path ?? shown[0]?.path ?? "";
    }
    testLecturesTitle.textContent = courseName ? `Which lecture in ${courseName}` : "Which lecture";
  } else if (next) {
    testTitle = next.name;
    testLecturesTitle.textContent = `Lectures for ${next.name} in ${courseName}`;
    testExamMoments = next.notes.map((note) => ({ path: note.path, at: Math.floor(note.start_ms / 1000) }));
  } else {
    testLecturesTitle.textContent = courseName ? `Lectures in ${courseName}` : "Lectures";
  }
  // without an exam date there's no "since the last exam", so the card says what it does instead
  const examWords = testCoverButtons.find((button) => button.dataset.cover === "exam")?.querySelector("span");
  if (examWords) {
    examWords.textContent = next
      ? "Everything since the last exam, with what was said to be on it asked first."
      : "Several lectures at once. Add an exam date on the course page to pick by exam.";
  }

  // what's ticked starts over for a different course or kind of test: everything since the last
  // exam when there's one coming, otherwise the past two weeks
  const picksFor = `${testCover}|${course}|${next?.name ?? ""}`;
  if (picksFor !== testPicksFor) {
    testPicksFor = picksFor;
    testPicked.clear();
    for (const path of next ? sinceLastExam() : pastTwoWeeks()) testPicked.add(path);
  } else {
    for (const path of [...testPicked]) if (!shown.some((lecture) => lecture.path === path)) testPicked.delete(path);
  }

  // quick ways to pick, for a test of more than one lecture
  testQuickPicks = [];
  if (testCover !== "one" && shown.length > 1) {
    const quick: [string, () => string[]][] = [];
    if (next) quick.push([lastExam ? "Since the last exam" : "Everything so far", sinceLastExam]);
    // Clear unticks everything, to pick just one or two by hand. it was called None, which read
    // like a kind of test (Dec 18)
    quick.push(["Past 2 weeks", pastTwoWeeks], ["All", () => shown.map((lecture) => lecture.path)], ["Clear", () => []]);
    testQuickPicks = quick.map(([label, paths]) => ({
      paths,
      button: makeButton(label, "test-quick-pick", () => {
        testPicked.clear();
        for (const path of paths()) testPicked.add(path);
        drawTestList();
      }),
    }));
  }
  testQuick.replaceChildren(...testQuickPicks.map((pick) => pick.button));

  drawTestList();
  await loadPracticeReady(shown.map((lecture) => lecture.path));
  if (drawing === testsDrawn) showTestReadiness();
}

// which section boxes are open, kept for each course. at first: the newest one, and in One
// lecture the one with the lecture picked
function openTestSections() {
  let open: string[] | null = null;
  try {
    const saved = JSON.parse(localStorage.getItem("testOpen") ?? "{}") as Record<string, string[]>;
    const keys = saved[testCourse ?? ""];
    if (Array.isArray(keys)) {
      // ones saved before a folder was renamed don't count
      const still = keys.filter((key) => testSections.some((section) => section.key === key));
      if (still.length > 0 || keys.length === 0) open = still;
    }
  } catch {
    // starts the usual way
  }
  const keys = new Set(open ?? (testSections[0] ? [testSections[0].key] : []));
  if (testCover === "one") {
    const picked = testSections.find((section) => section.lectures.some((lecture) => lecture.path === testLecture));
    if (picked) keys.add(picked.key);
  }
  return keys;
}

function saveOpenTestSections(keys: Set<string>) {
  try {
    const saved = JSON.parse(localStorage.getItem("testOpen") ?? "{}") as Record<string, string[]>;
    saved[testCourse ?? ""] = [...keys];
    localStorage.setItem("testOpen", JSON.stringify(saved));
  } catch {
    // they just won't be remembered
  }
}

function drawTestList() {
  if (testSections.length === 0) {
    testLectureList.replaceChildren(makeText("p", "test-empty", "No lectures in this course yet."));
    showTestReadiness();
    return;
  }
  const open = openTestSections();
  const saidAbout = (path: string) => testExamMoments.filter((moment) => moment.path === path).length;
  testLectureList.replaceChildren(
    ...testSections.map((section) => {
      const box = document.createElement("section");
      box.className = "test-section";
      box.dataset.key = section.key;
      const isOpen = open.has(section.key);
      box.classList.toggle("open", isOpen);

      const head = document.createElement("div");
      head.className = "test-section-head";
      if (testCover !== "one") {
        // ticks or unticks the whole section
        const all = document.createElement("input");
        all.type = "checkbox";
        all.className = "test-section-all";
        all.setAttribute("aria-label", `Pick all of ${section.title}`);
        all.addEventListener("change", () => {
          for (const lecture of section.lectures) {
            if (all.checked) testPicked.add(lecture.path);
            else testPicked.delete(lecture.path);
          }
          for (const row of box.querySelectorAll<HTMLInputElement>(".test-lecture input")) row.checked = all.checked;
          showTestReadiness();
        });
        head.append(all);
      }
      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "test-section-toggle";
      toggle.setAttribute("aria-expanded", String(isOpen));
      const words = document.createElement("span");
      words.className = "test-section-words";
      words.append(makeText("span", "test-section-title", section.title), makeText("span", "test-section-detail", ""));
      toggle.append(words, makeText("span", "test-section-picked", ""), makeText("span", "topic-group-arrow", ""));
      toggle.addEventListener("click", () => {
        const keys = openTestSections();
        if (keys.has(section.key)) keys.delete(section.key);
        else keys.add(section.key);
        saveOpenTestSections(keys);
        drawTestList();
        testLectureList.querySelector<HTMLElement>(`.test-section[data-key="${CSS.escape(section.key)}"] .test-section-toggle`)?.focus();
      });
      head.append(toggle);
      box.append(head);

      if (isOpen) {
        const rows = document.createElement("div");
        rows.className = "test-section-rows";
        for (const lecture of section.lectures) {
          const said = saidAbout(lecture.path);
          rows.append(testLectureRow(lecture, said ? `${said} about the exam` : ""));
        }
        box.append(rows);
      }
      return box;
    }),
  );
  showTestReadiness();
}

async function loadPracticeReady(paths: string[]) {
  if (!proNames || paths.length === 0) return;
  try {
    const ready = await invoke<PracticeReady[]>("plugin:lecture-pro|practice_ready", { paths });
    for (const item of ready) practiceReady.set(item.path, item.questions);
  } catch {
    // the rows just won't say
  }
}

function pickedTestLectures() {
  if (testCover === "one") return testShown.some((lecture) => lecture.path === testLecture) ? [testLecture] : [];
  return testShown.filter((lecture) => testPicked.has(lecture.path)).map((lecture) => lecture.path);
}

// each row says whether it has questions yet, and the buttons say what pressing them will do
function showTestReadiness() {
  for (const row of testLectureList.querySelectorAll<HTMLElement>(".test-lecture")) {
    const path = row.dataset.path!;
    const label = row.querySelector<HTMLElement>(".test-lecture-ready")!;
    const making = practiceMaking.get(path);
    const count = practiceReady.get(path);
    label.classList.remove("making", "missing");
    if (!proNames) {
      label.textContent = "";
    } else if (making !== undefined) {
      label.textContent =
        typeof making === "string"
          ? ({ checking: "Checking answers…", cooling: "Cooling down…" }[making] ?? "Getting ready…")
          : making > 0
            ? readingThen(making, "Writing questions…")
            : "Getting ready…";
      label.classList.add("making");
    } else if (count === undefined || count === null) {
      label.textContent = practiceTrouble.get(path) ? "Couldn't make questions" : "Not ready yet";
      label.classList.add("missing");
    } else {
      label.textContent = count === 0 ? "No questions" : `${count} ${count === 1 ? "question" : "questions"}`;
    }
  }
  // each section says how much of it is picked and how much isn't ready
  for (const box of testLectureList.querySelectorAll<HTMLElement>(".test-section")) {
    const section = testSections.find((other) => other.key === box.dataset.key);
    if (!section) continue;
    const paths = section.lectures.map((lecture) => lecture.path);
    const notReady = proNames ? paths.filter((path) => practiceReady.get(path) == null && !practiceMaking.has(path)).length : 0;
    const detail = box.querySelector<HTMLElement>(".test-section-detail")!;
    detail.textContent = countOf(paths.length, "lecture") + (notReady > 0 ? ` · ${notReady} not ready` : "");
    const picked = box.querySelector<HTMLElement>(".test-section-picked")!;
    if (testCover === "one") {
      picked.textContent = paths.includes(testLecture) ? "Picked" : "";
    } else {
      const here = paths.filter((path) => testPicked.has(path)).length;
      picked.textContent = here === 0 ? "" : here === paths.length ? "All picked" : `${here} of ${paths.length} picked`;
      const all = box.querySelector<HTMLInputElement>(".test-section-all");
      if (all) {
        all.checked = here === paths.length;
        all.indeterminate = here > 0 && here < paths.length;
      }
    }
  }
  // the quick pick that matches what's ticked stays lit (just the first, when two pick the same)
  const ticked = [...testPicked].sort().join("|");
  let lit = false;
  for (const pick of testQuickPicks) {
    const matches: boolean = !lit && [...pick.paths()].sort().join("|") === ticked;
    pick.button.setAttribute("aria-pressed", String(matches));
    lit ||= matches;
  }
  const picked = pickedTestLectures();
  const ready = picked.filter((path) => (practiceReady.get(path) ?? 0) > 0);
  const missing = picked.filter((path) => practiceReady.get(path) == null && !practiceMaking.has(path));
  const making = picked.filter((path) => practiceMaking.has(path));
  makeTestButton.disabled = proNames ? ready.length === 0 : false;
  prepareTestButton.hidden = !proNames || missing.length === 0;
  const canGet = missing.filter(canMake).length;
  const locked = missing.length > 0 && canGet === 0;
  prepareTestButton.textContent = locked ? "See the plans" : `Get ${countOf(canGet, "lecture")} ready`;
  if (!proNames) {
    testNote.textContent = "Practice tests come with Lecture Pro.";
  } else if (picked.length === 0) {
    testNote.textContent = "Pick at least one lecture.";
  } else if (making.length > 0) {
    testNote.textContent = `Getting questions ready for ${making.length === 1 ? "1 lecture" : `${making.length} lectures`}. About a minute each, and you can leave this page.`;
  } else if (locked) {
    testNote.textContent = `${ready.length > 0 ? `${missing.length === 1 ? "1 lecture isn't" : `${missing.length} lectures aren't`} ready yet, so the test uses the rest. ` : ""}Making questions for more lectures comes with Lecture Pro.`;
  } else if (ready.length === 0) {
    testNote.textContent = "These lectures don't have questions yet. Getting them ready takes about a minute each on your Mac.";
  } else if (missing.length > 0) {
    testNote.textContent = `${missing.length === 1 ? "1 lecture isn't" : `${missing.length} lectures aren't`} ready yet. The test uses the other ${ready.length === 1 ? "one" : ready.length}.`;
  } else {
    testNote.textContent = TEST_NOTE;
  }
}

async function prepareTests(picked: string[]) {
  if (picked.length === 0) return;
  const paths = picked.filter(canMake);
  if (paths.length === 0) {
    openPro();
    return;
  }
  for (const path of paths) {
    cancelling.delete(jobKey("practice", path));
    practiceTrouble.delete(path);
    practiceMaking.set(path, "soon");
  }
  showTestReadiness();
  try {
    const when = await invoke<string>("plugin:lecture-pro|prepare_practice", { paths });
    if (when === "done") {
      for (const path of paths) practiceMaking.delete(path);
      await loadPracticeReady(paths);
    }
  } catch (error) {
    for (const path of paths) practiceMaking.delete(path);
    showToast(String(error), 5000);
  }
  showTestReadiness();
}

prepareTestButton.addEventListener("click", () => {
  prepareTests(pickedTestLectures().filter((path) => practiceReady.get(path) == null && !practiceMaking.has(path)));
});

makeTestButton.addEventListener("click", async () => {
  if (!proNames) {
    showToast("Practice tests come with Lecture Pro", 4000);
    return;
  }
  const picked = pickedTestLectures();
  const ready = picked.filter((path) => (practiceReady.get(path) ?? 0) > 0);
  const kinds = TEST_KINDS.filter((_, index) => testKindBoxes[index]?.checked);
  if (kinds.length === 0) {
    testNote.textContent = "Pick at least one kind of question.";
    return;
  }
  const count = Number(testCountButtons.find((button) => button.getAttribute("aria-checked") === "true")?.textContent) || 10;
  // the exam's moments always go first before an exam, and your focus topics if you asked
  const first = testCover === "exam" ? [...testExamMoments] : [];
  if (testFocusBox.checked) first.push(...(await focusMoments(ready)));
  makeTestButton.disabled = true;
  try {
    const lecture = allLectures.find((other) => other.path === ready[0]);
    const title = testCover === "exam" && testTitle ? testTitle : ready.length === 1 && lecture ? lectureName(lecture) : "Your lectures";
    const started = await beginTest(ready, count, kinds, first, title, testCover === "exam" ? testExamMoments : []);
    if (!started) {
      testNote.textContent = "No questions of those kinds in these lectures. Try ticking another kind.";
      return;
    }
    if (testRun && testRun.questions.length < count) {
      showToast(`These lectures only have ${countOf(testRun.questions.length, "question")} of the kinds you picked, so that's how long this test is`, 6000);
    }
    // the ones that weren't ready get made for next time (not the ones that need Pro, that
    // would open the plans on top of the test)
    const missing = picked.filter((path) => practiceReady.get(path) == null && !practiceMaking.has(path) && canMake(path));
    if (missing.length > 0) prepareTests(missing);
    drawTests();
  } catch (error) {
    testNote.textContent = String(error);
  } finally {
    makeTestButton.disabled = false;
  }
});

// asks Pro for the questions and starts the test. false when none came back (an empty test
// would have nothing to show)
async function beginTest(lectures: string[], count: number, kinds: TestKind[], first: { path: string; at: number }[], title: string, exam: { path: string; at: number }[]) {
  const questions = await invoke<TestQuestion[]>("plugin:lecture-pro|practice_test", { lectures, count, kinds, first });
  if (questions.length === 0) return false;
  testRun = { wordsFrom: Math.floor(Math.random() * 1000), title, questions, answers: freshAnswers(questions), at: 0, exam, saved: false };
  showingResults = false;
  if (testRun.answers.some((answer) => answer.usingMath)) loadMathpad();
  return true;
}

// the starred topics and the ones you missed, in the courses these lectures are in
async function focusMoments(paths: string[]) {
  const courses = [...new Set(paths.map((path) => placeOfLecture(path)?.split("/")[0]).filter((course): course is string => Boolean(course)))];
  const moments: { path: string; at: number }[] = [];
  for (const course of courses) {
    try {
      const found = await invoke<CourseTopics>("plugin:lecture-pro|course_topics", { course });
      for (const topic of found.topics) {
        if (!topic.starred && topic.missed === 0) continue;
        for (const seen of topic.appearances) if (seen.at !== null) moments.push({ path: seen.path, at: seen.at });
      }
    } catch {
      // a course it can't read just doesn't add any
    }
  }
  return moments;
}

// --- taking it ---

function testIsAboutExam(question: TestQuestion, run: TestRun) {
  return question.at !== null && run.exam.some((moment) => moment.path === question.path && Math.abs(moment.at - question.at!) <= 150);
}

function lectureTitleOf(path: string) {
  const lecture = allLectures.find((other) => other.path === path);
  return lecture ? lectureName(lecture) : "the lecture";
}

// plays that moment of the lecture. the test waits under Practice tests
async function hearMoment(path: string, at: number) {
  await openFromList(path);
  if (currentPath !== path) return;
  resumeSpot = false;
  const play = () => {
    player.currentTime = Math.max(0, at - JUMP_EARLY_SECS);
    player.play().catch(() => {});
    followAgain();
  };
  if (player.readyState >= 1) play();
  else player.addEventListener("loadedmetadata", play, { once: true });
  if (testRun && !showingResults) showToast("Your test is waiting under Practice tests", 4000);
}

function hearItButton(question: { path: string; at: number | null }) {
  if (question.at === null) return null;
  const at = question.at;
  return makeButton(`Hear it in ${lectureTitleOf(question.path)} at ${formatTime(at * 1000)}`, "hear-it", () => hearMoment(question.path, at));
}

// keeps what's in the math box showing now, before the question is drawn again
let saveMathBox: (() => void) | null = null;

// where you write a short answer: words, or the math box. the switch under it changes which
function answerBox(answer: TestAnswer) {
  const area = document.createElement("div");
  area.className = "test-answer";
  const usingMath = answer.usingMath && !mathpadBroken;
  let keys: HTMLElement | null = null;

  if (usingMath && mathpad) {
    const loaded = mathpad;
    const box = loaded.makeMathBox(answer.math, "Type your answer here", (latex) => (answer.math = latex));
    saveMathBox = () => (answer.math = loaded.mathIn(box.field));
    area.append(box.element);
    keys = mathpad.makeMathKeys(box.field);
    keys.hidden = !mathKeysOpen();
  } else if (usingMath) {
    // only the first time, and it's quick
    const waiting = document.createElement("div");
    waiting.className = "math-box waiting";
    waiting.append(makeText("span", "math-box-hint", "Getting the math box ready…"));
    area.append(waiting);
    loadMathpad().then(() => {
      if (testRun && !showingResults && waiting.isConnected) drawTestRun();
    });
  } else {
    const typed = document.createElement("textarea");
    typed.className = "test-typed";
    typed.rows = 3;
    typed.placeholder = "Type your answer here";
    typed.value = answer.typed;
    typed.addEventListener("input", () => (answer.typed = typed.value));
    area.append(typed);
  }

  const tools = document.createElement("div");
  tools.className = "answer-tools";
  if (!mathpadBroken) {
    const modes = document.createElement("div");
    modes.className = "answer-modes";
    modes.setAttribute("role", "group");
    modes.setAttribute("aria-label", "Write it in");
    for (const [label, math] of [["Words", false], ["Math", true]] as const) {
      const button = makeButton(label, "", () => {
        if (answer.usingMath === math) return;
        answer.usingMath = math;
        drawTestRun();
      });
      button.setAttribute("aria-pressed", String(answer.usingMath === math));
      modes.append(button);
    }
    tools.append(modes);
  }
  if (keys) {
    const panel = keys;
    tools.append(makeText("span", "answer-tip", "/ makes a fraction, ^ a power, sqrt a root"));
    const toggle = makeButton(panel.hidden ? "Math keys" : "Hide math keys", "answer-keys-button", () => {
      panel.hidden = !panel.hidden;
      toggle.textContent = panel.hidden ? "Math keys" : "Hide math keys";
      toggle.setAttribute("aria-expanded", String(!panel.hidden));
      try {
        localStorage.setItem("mathKeys", panel.hidden ? "closed" : "open");
      } catch {
        // they just start closed next time
      }
      area.querySelector<HTMLElement>("math-field")?.focus();
    });
    toggle.setAttribute("aria-expanded", String(!panel.hidden));
    // the box keeps the keyboard while you open and close them
    toggle.addEventListener("mousedown", (event) => event.preventDefault());
    tools.append(toggle);
  }
  area.append(tools);
  if (keys) area.append(keys);
  return area;
}

function mathKeysOpen() {
  try {
    return localStorage.getItem("mathKeys") === "open";
  } catch {
    return false;
  }
}

// what you wrote, once the answer is showing
function yourAnswer(answer: TestAnswer) {
  const yours = document.createElement("div");
  yours.className = "test-yours";
  yours.append(makeText("span", "test-key-label", "Your answer"));
  const words = document.createElement("span");
  const written = answer.usingMath && !mathpadBroken ? (answer.math ? `$${answer.math}$` : "") : answer.typed.trim();
  if (!written) words.className = "test-yours-empty";
  words.append(...(written ? cardText(written) : [document.createTextNode(answer.skipped ? "Skipped" : "You didn't write one")]));
  yours.append(words);
  return yours;
}

// a short answer the calculator can compare with the key (math, or a number): the same answer
// written another way is marked right by itself. words, and anything it can't read, you check
// yourself the way you always did
async function compareWithKey(run: TestRun, index: number) {
  const answer = run.answers[index];
  const question = run.questions[index];
  const written = answer.usingMath && !mathpadBroken ? answer.math.trim() : answer.typed.trim();
  if (!written || answer.right !== null) return;
  let match: { verdict: "same" | "different" | "unknown"; missing_constant: boolean } | null;
  try {
    match = await invoke("plugin:lecture-pro|answer_matches", { typed: answer.usingMath ? `$${written}$` : written, key: question.answer });
  } catch {
    return;
  }
  // moved on, already graded it yourself, or nothing came back (an older Pro)
  if (!match || testRun !== run || answer.right !== null || (match.verdict !== "same" && match.verdict !== "different")) return;
  answer.matched = match.verdict;
  if (match.verdict === "same") {
    answer.right = true;
    answer.noConstant = match.missing_constant;
  }
  if (run.at === index && !showingResults) drawTestRun();
}

// what it says when you check an answer. a different one each question, never the same twice in
// a row, kind either way
const RIGHT_WORDS = ["Right", "That's it", "Correct", "Nailed it", "Yes, exactly", "Spot on", "You've got it", "Exactly right", "Good one"];
const WRONG_WORDS = ["Not quite", "Not this time", "That's not it", "Not the one", "Good try, but no", "Missed this one", "Not quite right"];

function verdictWords(run: TestRun, index: number, right: boolean) {
  const words = right ? RIGHT_WORDS : WRONG_WORDS;
  return words[(run.wordsFrom + index) % words.length];
}

// the ⚠ check, the same as notes and cards: a number in the answer that wasn't said around that
// part of class. the wrong choices are left out (they're meant to be wrong), and so is a
// statement that's false on purpose
const testFlags = new WeakMap<TestQuestion, string[]>();

function testCheckText(question: TestQuestion) {
  const parts = [question.answer === "true" || question.answer === "false" ? "" : question.answer, question.why ?? ""];
  if (question.kind !== "truefalse" || question.answer === "true") parts.unshift(question.question);
  return parts.filter(Boolean).join("\n");
}

function flagTestAnswer(run: TestRun, index: number, card: HTMLElement) {
  const question = run.questions[index];
  // checked by the calculator or the checker: no ⚠ (see drawCards)
  if (verified(question.checked)) return;
  const show = (numbers: string[]) => {
    if (numbers.length === 0 || card.querySelector(".number-check")) return;
    const warning = numberWarning(numbers);
    warning.textContent = warning.textContent!.replace("Click the time to check it", "The answer key may be wrong here");
    card.querySelector(".test-question")!.after(warning);
  };
  const known = testFlags.get(question);
  if (known) return show(known);
  const text = testCheckText(question);
  if (!text) return;
  notSaid(question.path, [{ text, at: question.at }]).then(([numbers]) => {
    testFlags.set(question, numbers ?? []);
    // still on this question?
    if (testRun === run && run.at === index && card.isConnected) show(numbers ?? []);
  });
}

function drawTestRun() {
  saveMathBox?.();
  saveMathBox = null;
  const run = testRun!;
  const question = run.questions[run.at];
  const answer = run.answers[run.at];
  const last = run.at === run.questions.length - 1;

  const top = document.createElement("div");
  top.className = "test-top";
  const counter = document.createElement("span");
  counter.className = "test-counter";
  counter.append("Question ", makeText("strong", "", String(run.at + 1)), ` of ${run.questions.length}`);
  top.append(makeText("span", "test-kicker", `Practice test · ${run.title}`), counter, makeButton("End test", "study-share", finishTest));

  const bar = document.createElement("div");
  bar.className = "test-progress";
  const fill = document.createElement("span");
  fill.style.width = `${(run.at / run.questions.length) * 100}%`;
  bar.append(fill);

  const card = document.createElement("section");
  card.className = "test-card";
  if (testIsAboutExam(question, run)) card.append(makeText("span", "test-exam-tag", "Your professor talked about this for the exam"));
  const words = document.createElement("h2");
  words.className = "test-question";
  words.append(...noteText(question.question, question.path));
  card.append(words);

  const pick = (value: string) => {
    if (answer.checked) return;
    answer.picked = value;
    drawTestRun();
  };

  if (question.kind === "choice" || question.kind === "truefalse") {
    const options = question.kind === "choice" ? question.choices : ["true", "false"];
    const list = document.createElement("div");
    list.className = "test-choices";
    list.setAttribute("role", "radiogroup");
    options.forEach((option, index) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "test-choice";
      button.setAttribute("role", "radio");
      button.setAttribute("aria-checked", String(answer.picked === option));
      const letter = question.kind === "choice" ? "ABCDE"[index] : option === "true" ? "T" : "F";
      button.append(makeText("span", "test-letter", letter));
      const text = document.createElement("span");
      if (question.kind === "choice") text.append(...noteText(option, question.path));
      else text.textContent = option === "true" ? "True" : "False";
      button.append(text);
      if (answer.checked) {
        button.disabled = true;
        if (option === question.answer) button.classList.add("right");
        else if (option === answer.picked) button.classList.add("wrong");
      }
      button.addEventListener("click", () => pick(option));
      list.append(button);
    });
    card.append(list);
  } else {
    card.append(answer.checked ? yourAnswer(answer) : answerBox(answer));
    if (answer.checked) {
      const key = document.createElement("div");
      key.className = "test-key";
      key.append(makeText("span", "test-key-label", "The answer"));
      const keyWords = document.createElement("span");
      keyWords.append(...cardText(question.answer, question.path));
      key.append(keyWords);
      card.append(key);
    }
  }

  if (answer.checked) flagTestAnswer(run, run.at, card);

  if (answer.checked && answer.right !== null) {
    const verdict = document.createElement("div");
    verdict.className = `test-verdict ${answer.right ? "right" : "wrong"}`;
    verdict.append(makeText("strong", "", verdictWords(run, run.at, answer.right)));
    if (answer.matched === "same") {
      verdict.append(makeText("span", "test-matched", "It's the answer key, written another way."));
      if (answer.noConstant) verdict.append(makeText("span", "test-matched", "Remember the + C on an indefinite integral."));
    }
    if (question.why) {
      const why = document.createElement("span");
      why.append(...noteText(question.why, question.path));
      verdict.append(why);
    }
    const hear = hearItButton(question);
    if (hear) verdict.append(hear);
    card.append(verdict);
  }

  // how the answer key was checked, once you've answered (it gives the answer away)
  if (answer.checked && !answer.skipped) card.append(checkLine({ kind: "question", path: question.path, question }));

  const actions = document.createElement("div");
  actions.className = "test-actions";
  const next = () => {
    if (last) finishTest();
    else {
      run.at++;
      drawTestRun();
    }
  };
  // the buttons go in the middle and stay there (fillControls): Hear it at… on the right, the
  // note that your answer doesn't look like the key on the left
  const middle: HTMLElement[] = [];
  let right: HTMLElement | null = null;
  let left: HTMLElement | null = null;
  if (!answer.checked) {
    middle.push(
      makeButton("Skip", "study-button", () => {
        answer.skipped = true;
        answer.checked = true;
        next();
      }),
    );
    if (question.kind === "short") {
      middle.push(
        makeButton("Show the answer", "study-button primary", () => {
          answer.checked = true;
          drawTestRun();
          compareWithKey(run, run.at);
        }),
      );
    } else {
      const check = makeButton("Check", "study-button primary", () => {
        answer.checked = true;
        answer.right = answer.picked === question.answer;
        drawTestRun();
      });
      check.disabled = answer.picked === null;
      middle.push(check);
    }
  } else if (question.kind === "short" && answer.right === null && !answer.skipped) {
    // you check a short answer yourself
    const grade = (gotIt: boolean) => {
      answer.right = gotIt;
      drawTestRun();
    };
    right = hearItButton(question);
    if (answer.matched === "different") left = makeText("span", "test-mismatch", "This doesn't look like the answer key");
    middle.push(makeButton("I missed it", "study-button", () => grade(false)), makeButton("I got it", "study-button primary", () => grade(true)));
  } else {
    middle.push(makeButton(last ? "See how it went" : "Next question", "study-button primary", next));
  }
  fillControls(actions, middle, right, left);

  testRunBox.replaceChildren(top, bar, card, actions);
  // a short answer starts in its box. otherwise the main button is where Return goes
  const box = card.querySelector<HTMLElement>(".test-typed, math-field");
  if (box) box.focus({ preventScroll: true });
  else actions.querySelector<HTMLButtonElement>(".study-button.primary:not(:disabled)")?.focus({ preventScroll: true });
}

// 1 to 4 or A to D picks a choice, T or F for true or false, Return presses the main button.
// typing in the answer box is left alone, ⌘Return there shows the answer. the math box is one
// line, so Return there does too
document.addEventListener("keydown", (event) => {
  if (page !== "tests" || !testRun || showingResults || event.altKey || event.ctrlKey) return;
  if (document.querySelector("dialog[open]")) return;
  const typing = (event.target as HTMLElement).closest("textarea, input, math-field");
  const submits = event.key === "Enter" && (event.metaKey || typing?.tagName === "MATH-FIELD");
  if (typing && !submits) return;
  const question = testRun.questions[testRun.at];
  const answer = testRun.answers[testRun.at];
  if (event.metaKey && event.key !== "Enter") return;
  if (event.key === "Enter") {
    const main = testRunBox.querySelector<HTMLButtonElement>(".test-actions .study-button.primary:not(:disabled)");
    if (main && (event.target as HTMLElement).tagName !== "BUTTON") {
      event.preventDefault();
      main.click();
    }
    return;
  }
  if (answer.checked) return;
  const key = event.key.toUpperCase();
  let value: string | undefined;
  if (question.kind === "choice") {
    const index = "1234".includes(key) ? Number(key) - 1 : "ABCD".indexOf(key);
    value = index >= 0 ? question.choices[index] : undefined;
  } else if (question.kind === "truefalse") {
    value = key === "T" ? "true" : key === "F" ? "false" : undefined;
  }
  if (value !== undefined) {
    event.preventDefault();
    answer.picked = value;
    drawTestRun();
  }
});

function finishTest() {
  const run = testRun;
  if (!run) return;
  showingResults = true;
  if (!run.saved) {
    run.saved = true;
    // only what you answered counts toward "needs work", skips don't
    const answers = run.questions
      .map((question, index) => ({ question, answer: run.answers[index] }))
      .filter(({ answer }) => answer.right !== null)
      .map(({ question, answer }) => ({ path: question.path, question: question.question, at: question.at, right: answer.right }));
    invoke("plugin:lecture-pro|save_test", { answers }).catch(() => {});
  }
  drawTests();
}

// --- how it went ---

function drawTestResults(): void {
  const run = testRun;
  if (!run) {
    showingResults = false;
    drawTests();
    return;
  }
  const rows = run.questions.map((question, index) => ({ question, answer: run.answers[index] }));
  const answered = rows.filter(({ answer }) => answer.right !== null);
  const right = answered.filter(({ answer }) => answer.right).length;
  const skipped = rows.length - answered.length;
  const missed = rows.filter(({ answer }) => answer.right === false);

  const summary = document.createElement("section");
  summary.className = "test-score";
  const score = document.createElement("span");
  score.className = "test-score-number";
  score.append(String(right), makeText("span", "", ` / ${rows.length}`));
  const words = skipped > 0 ? `${skipped} skipped. ` : "";
  summary.append(
    makeText("span", "test-kicker", `Practice test · ${run.title}`),
    score,
    makeText("p", "test-score-words", `${words}${missed.length === 0 ? (answered.length ? "Nothing missed." : "") : `${missed.length} to go back over, each with the moment it was said.`}`),
  );
  const buttons = document.createElement("div");
  buttons.className = "test-actions";
  if (missed.length > 0) {
    buttons.append(
      makeButton(`Try the ${missed.length === 1 ? "one" : missed.length} I missed again`, "study-button primary", () => {
        const questions = missed.map(({ question }) => question);
        testRun = {
          ...run,
          wordsFrom: run.wordsFrom + 7,
          title: `${run.title}, again`,
          questions,
          answers: freshAnswers(questions),
          at: 0,
          saved: false,
        };
        showingResults = false;
        drawTests();
      }),
    );
  }
  buttons.append(
    makeButton("New test", missed.length ? "study-button" : "study-button primary", () => {
      testRun = null;
      showingResults = false;
      drawTests();
    }),
  );
  summary.append(buttons);

  // by lecture: how many right of how many asked
  const byLecture = document.createElement("section");
  byLecture.className = "test-by-lecture";
  byLecture.append(makeText("h3", "test-section-title", "By lecture"));
  const lectures = [...new Set(rows.map(({ question }) => question.path))];
  for (const path of lectures) {
    const mine = rows.filter(({ question }) => question.path === path);
    const got = mine.filter(({ answer }) => answer.right).length;
    const row = document.createElement("div");
    row.className = "test-lecture-score";
    const meter = document.createElement("span");
    meter.className = "test-meter";
    const fill = document.createElement("span");
    fill.style.width = `${(got / mine.length) * 100}%`;
    meter.append(fill);
    row.append(makeText("span", "test-lecture-score-name", lectureTitleOf(path)), meter, makeText("span", "test-lecture-score-number", `${got} / ${mine.length}`));
    byLecture.append(row);
  }

  const top = document.createElement("div");
  top.className = "test-results-top";
  top.append(summary, byLecture);

  const parts: HTMLElement[] = [top];
  if (missed.length > 0) {
    parts.push(makeText("h3", "test-section-title", missed.length === 1 ? "The one you missed" : `The ${missed.length} you missed`));
    const list = document.createElement("ol");
    list.className = "test-missed";
    for (const { question, answer } of missed) {
      const item = document.createElement("li");
      const text = document.createElement("div");
      text.className = "test-missed-words";
      const asked = document.createElement("span");
      asked.className = "test-missed-question";
      asked.append(...noteText(question.question, question.path));
      const fix = document.createElement("span");
      fix.className = "test-missed-fix";
      const show = (value: string) => (question.kind === "truefalse" ? (value === "true" ? "true" : "false") : value);
      if (question.kind === "short") {
        fix.append("The answer: ", ...noteText(question.answer, question.path));
      } else {
        fix.append("You said ", ...noteText(show(answer.picked ?? "")), ". It's ", ...noteText(show(question.answer)), ".");
      }
      text.append(asked, fix);
      item.append(text);
      const hear = hearItButton(question);
      if (hear) item.append(hear);
      list.append(item);
    }
    parts.push(list);
  }
  testResultsBox.replaceChildren(...parts);
}

// --- Pro getting questions ready ---

listen<[string, number]>("practice-progress", (event) => {
  const [path, progress] = event.payload;
  if (cancelling.has(jobKey("practice", path))) return;
  practiceMaking.set(path, progress);
  if (page === "tests" && !testRun) showTestReadiness();
  if (page === "focus") showFocusWaiting();
  redrawTestTab(path);
});

listen<[string, string]>("practice-waiting", (event) => {
  const [path, why] = event.payload;
  if (cancelling.has(jobKey("practice", path))) return;
  practiceMaking.set(path, why);
  if (page === "tests" && !testRun) showTestReadiness();
  if (page === "focus") showFocusWaiting();
  redrawTestTab(path);
});

listen<string>("practice-ready", async (event) => {
  const path = event.payload;
  cancelling.delete(jobKey("practice", path));
  practiceMaking.delete(path);
  practiceTrouble.delete(path);
  await loadPracticeReady([path]);
  if (page === "tests" && !testRun) showTestReadiness();
  if (page === "focus") drawFocus();
  redrawTestTab(path);
});

// topics come before a lecture's questions, and on their own for Find their topics
listen<[string, number]>("topics-progress", (event) => {
  const [path, progress] = event.payload;
  topicsMaking.set(path, progress);
  if (page === "focus") showFocusWaiting();
});

listen<[string, string]>("topics-waiting", (event) => {
  const [path, why] = event.payload;
  topicsMaking.set(path, why);
  if (page === "focus") showFocusWaiting();
});

listen<string>("topics-ready", (event) => {
  topicsMaking.delete(event.payload);
  if (page === "focus") drawFocus();
});

listen<[string, string]>("topics-stopped", (event) => {
  const [path, why] = event.payload;
  topicsMaking.delete(path);
  if (why && page === "focus") showToast(`Couldn't find the topics in ${lectureTitleOf(path)}. ${why}`, 5000);
  if (page === "focus") drawFocus();
});

listen<[string, string]>("practice-stopped", (event) => {
  const [path, why] = event.payload;
  cancelling.delete(jobKey("practice", path));
  practiceMaking.delete(path);
  if (why) practiceTrouble.set(path, why);
  if (page === "tests" && !testRun) showTestReadiness();
  if (page === "focus") drawFocus();
  redrawTestTab(path);
});

// the Practice test tab under Flashcards, when it's showing this lecture
function redrawTestTab(path: string) {
  if (page === "cards" && studying && studyMode === "test" && currentPath === path) drawCards();
}

// --- Focus topics (Pro): every topic a course taught, followed from lecture to lecture.
// starred ones and the ones you missed on a test go first, and practice tests ask about them
// first when "Ask about mine first" is on ---

type TopicAppearance = { path: string; at: number | null; level: number };
type CourseTopic = { key: string; name: string; level: number; appearances: TopicAppearance[]; missed: number; starred: boolean };
type CourseTopics = { topics: CourseTopic[]; lectures: number; waiting: string[] };

const focusCourses = document.querySelector<HTMLElement>("#focus-courses")!;
const focusInput = document.querySelector<HTMLInputElement>("#focus-input")!;
const focusWaiting = document.querySelector<HTMLElement>("#focus-waiting")!;
const focusList = document.querySelector<HTMLElement>("#focus-list")!;
let focusCourse = "";
let focusDrawn = 0;
let focusShown: CourseTopics | null = null;
const LEVEL_WORDS = ["", "Introduced", "Practiced", "Went further"];

// the course of the lecture you last had open, or the first one with lectures
function pickFocusCourse() {
  const courses = places.filter((place) => place.course && allLectures.some((lecture) => lectureIsIn(lecture.path, place.path)));
  if (courses.some((course) => course.path === focusCourse)) return courses;
  const fromLecture = currentPath ? placeOfLecture(currentPath)?.split("/")[0] : undefined;
  focusCourse = courses.find((course) => course.path === fromLecture)?.path ?? courses[0]?.path ?? "";
  return courses;
}

async function drawFocus() {
  const drawing = ++focusDrawn;
  const courses = pickFocusCourse();
  focusCourses.hidden = courses.length < 2;
  focusCourses.replaceChildren(
    ...courses.map((course) => {
      const chip = makeButton(course.name, "deck-chip", () => {
        focusCourse = course.path;
        drawFocus();
      });
      chip.setAttribute("aria-pressed", String(course.path === focusCourse));
      return chip;
    }),
  );
  if (!proNames) {
    focusWaiting.hidden = true;
    focusList.replaceChildren(focusEmpty("Focus topics come with Lecture Pro", "It finds every topic in your lectures and follows each one as it gets harder, so you know what to study."));
    return;
  }
  if (!focusCourse) {
    focusWaiting.hidden = true;
    focusList.replaceChildren(focusEmpty("No courses yet", "Make a course in the sidebar and put lectures in it. Each course gets its own topics."));
    return;
  }
  try {
    const found = await invoke<CourseTopics>("plugin:lecture-pro|course_topics", { course: focusCourse });
    if (drawing !== focusDrawn || page !== "focus") return;
    focusShown = found;
  } catch (error) {
    if (drawing !== focusDrawn) return;
    focusShown = null;
    focusList.replaceChildren(focusEmpty("Couldn't read this course's topics", String(error)));
    return;
  }
  showFocusWaiting();
  drawFocusTopics();
}

function focusEmpty(title: string, words: string) {
  const box = document.createElement("div");
  box.className = "focus-empty";
  box.append(makeText("p", "focus-empty-title", title), makeText("p", "focus-empty-words", words));
  return box;
}

// lectures in the course that don't have topics yet: being made, or a button to make them
function showFocusWaiting() {
  const shown = focusShown;
  if (!shown) return;
  // getting practice questions ready makes the topics too, first
  const beingFound = (path: string) => topicsMaking.has(path) || practiceMaking.has(path);
  const making = shown.waiting.filter(beingFound);
  const missing = shown.waiting.filter((path) => !beingFound(path) && !practiceTrouble.has(path));
  focusWaiting.hidden = making.length === 0 && missing.length === 0;
  if (making.length > 0) {
    focusWaiting.replaceChildren(
      makeText("span", "naming-dot", ""),
      makeText("span", "", `Finding topics in ${making.length === 1 ? "1 lecture" : `${making.length} lectures`}. About a minute each, it keeps going if you leave.`),
    );
  } else if (missing.length > 0 && !missing.some(canMake)) {
    focusWaiting.replaceChildren(
      makeText("span", "", `${missing.length === 1 ? "1 lecture doesn't" : `${missing.length} lectures don't`} have topics yet. Finding them comes with Lecture Pro.`),
      makeButton("See the plans", "study-button", () => openPro()),
    );
  } else if (missing.length > 0) {
    const finding = missing.filter(canMake);
    focusWaiting.replaceChildren(
      makeText("span", "", `${finding.length === 1 ? "1 lecture doesn't" : `${finding.length} lectures don't`} have topics yet.`),
      makeButton(`Find ${finding.length === 1 ? "its" : "their"} topics`, "study-button", () => {
        for (const path of finding) topicsMaking.set(path, "soon");
        showFocusWaiting();
        // just the topics first, about a minute a lecture. the practice questions come after
        invoke<string>("plugin:lecture-pro|find_topics", { paths: finding })
          .then((when) => {
            if (when === "done") {
              for (const path of finding) topicsMaking.delete(path);
              drawFocus();
            }
          })
          .catch((error) => {
            for (const path of finding) topicsMaking.delete(path);
            showToast(String(error), 5000);
            showFocusWaiting();
          });
      }),
    );
  }
}

// the topics, in boxes you open and close: Your focus (starred, and what you missed on a test)
// first, then one box per section, like 7.4, in the order they were taught. a course has 80
// topics or more, too many for one list (Dec 17). a lecture that isn't in a section is its own box
// back: topics first taught in an earlier box that came up again in this one, with when
type TopicBack = { topic: CourseTopic; seen: TopicAppearance[]; from: string };
type TopicGroup = { key: string; title: string; detail: string; topics: CourseTopic[]; back: TopicBack[]; first: number; focus: boolean };

const FOCUS_GROUP = "focus";

function drawFocusTopics() {
  const shown = focusShown;
  if (!shown) return;
  if (shown.topics.length === 0) {
    focusList.replaceChildren(
      focusEmpty(
        "No topics yet",
        shown.lectures === 0 ? "This course doesn't have any lectures yet." : "Topics show up once Lecture has read this course's lectures, right after their notes and flashcards.",
      ),
    );
    return;
  }
  const search = focusInput.value.trim().toLowerCase();
  const matching = shown.topics.filter((topic) => !search || topic.name.toLowerCase().includes(search));
  if (matching.length === 0) {
    focusList.replaceChildren(focusEmpty(`Nothing called “${focusInput.value.trim()}” yet`, "It hasn't come up in this course's lectures, or it goes by another name. Try a shorter word."));
    return;
  }

  const groups = topicGroups(matching);
  const open = openTopicGroups(groups);
  const parts: HTMLElement[] = [];
  if (!search) {
    // how many, and a way to open or close them all at once
    const lectures = new Set(shown.topics.flatMap((topic) => topic.appearances.map((seen) => seen.path))).size;
    const bar = document.createElement("div");
    bar.className = "focus-bar";
    const allOpen = groups.every((group) => open.has(group.key));
    bar.append(
      makeText("span", "focus-count", `${countOf(shown.topics.length, "topic")} from ${countOf(lectures, "lecture")}`),
      makeButton(allOpen ? "Close all" : "Open all", "focus-all", () => {
        saveOpenTopicGroups(allOpen ? [] : groups.map((group) => group.key));
        drawFocusTopics();
      }),
    );
    parts.push(bar);
  }
  // while you search, every box with a match starts open (close one and it stays closed for that
  // search), and the ones you had open come back after
  if (search !== focusSearchFor) {
    focusSearchFor = search;
    focusSearchClosed.clear();
  }
  for (const group of groups) parts.push(topicGroupBox(group, search ? !focusSearchClosed.has(group.key) : open.has(group.key)));
  focusList.replaceChildren(...parts);
}

// the box a lecture's topics go in: its section, or the lecture itself if it isn't in one
function topicGroupKey(path: string) {
  const place = placeOfLecture(path);
  return place !== null && place.includes("/") ? `section:${place}` : `lecture:${path}`;
}

function topicGroups(topics: CourseTopic[]): TopicGroup[] {
  const groups = new Map<string, TopicGroup>();
  const groupFor = (path: string) => {
    const key = topicGroupKey(path);
    let group = groups.get(key);
    if (!group) {
      const place = placeOfLecture(path);
      const lecture = allLectures.find((other) => other.path === path);
      const title = key.startsWith("section:") && place ? folderTitle(place, 1) : lecture ? lectureName(lecture) : "A lecture";
      group = { key, title, detail: "", topics: [], back: [], first: Infinity, focus: false };
      groups.set(key, group);
    }
    group.first = Math.min(group.first, recordedAt(path));
    return group;
  };
  for (const topic of topics) {
    const [firstSeen, ...later] = topic.appearances;
    if (!firstSeen) continue;
    const home = groupFor(firstSeen.path);
    home.topics.push(topic);
    // it came back in a later section: it shows there too, as a short row that leads back here
    const elsewhere = new Map<string, TopicAppearance[]>();
    for (const seen of later) {
      const key = topicGroupKey(seen.path);
      if (key === home.key) continue;
      groupFor(seen.path);
      elsewhere.set(key, [...(elsewhere.get(key) ?? []), seen]);
    }
    for (const [key, seen] of elsewhere) groups.get(key)!.back.push({ topic, seen, from: home.title });
  }
  // in the order they were taught: by lecture, then by when in the lecture
  const when = (seen: TopicAppearance) => recordedAt(seen.path) * 100_000 + (seen.at ?? 0);
  const sections = [...groups.values()].sort((a, b) => a.first - b.first);
  for (const group of sections) {
    group.topics.sort((a, b) => when(a.appearances[0]) - when(b.appearances[0]));
    group.back.sort((a, b) => when(a.seen[0]) - when(b.seen[0]));
    const lectures = new Set([...group.topics.map((topic) => topic.appearances[0].path), ...group.back.flatMap((back) => back.seen.map((seen) => seen.path))]);
    group.detail = groupDetail(group, lectures.size);
  }

  const focus = topics.filter((topic) => topic.starred || topic.missed > 0);
  if (focus.length === 0) return sections;
  const latest = (topic: CourseTopic) => Math.max(...topic.appearances.map((seen) => recordedAt(seen.path)));
  focus.sort((a, b) => Number(b.starred) - Number(a.starred) || b.missed - a.missed || latest(b) - latest(a));
  const yours: TopicGroup = {
    key: FOCUS_GROUP,
    title: "Your focus",
    detail: `${countOf(focus.length, "topic")}. Starred, and the ones you missed on a test`,
    topics: focus,
    back: [],
    first: 0,
    focus: true,
  };
  return [yours, ...sections];
}

function countOf(count: number, thing: string) {
  return `${count} ${thing}${count === 1 ? "" : "s"}`;
}

function groupDetail(group: TopicGroup, lectures: number) {
  const topics = group.topics;
  const words = [group.back.length > 0 ? `${topics.length} new` : countOf(topics.length, "topic")];
  if (group.back.length > 0) words.push(`${group.back.length} back from earlier`);
  if (lectures > 1) words.push(`from ${lectures} lectures`);
  const missed = topics.filter((topic) => topic.missed > 0).length;
  const starred = topics.filter((topic) => topic.starred).length;
  if (missed > 0) words.push(`${missed} missed on a test`);
  if (starred > 0) words.push(`${starred} starred`);
  return words.join(" · ");
}

// which boxes are open, kept for each course. the first time: Your focus, or the newest section.
// boxes saved before a folder was renamed don't count, so it doesn't start with everything closed
function openTopicGroups(groups: TopicGroup[]) {
  try {
    const saved = JSON.parse(localStorage.getItem("focusOpen") ?? "{}") as Record<string, string[]>;
    const keys = saved[focusCourse];
    if (Array.isArray(keys)) {
      const still = keys.filter((key) => groups.some((group) => group.key === key));
      if (still.length > 0 || keys.length === 0) return new Set(still);
    }
  } catch {
    // starts the usual way
  }
  const start = groups.find((group) => group.focus) ?? groups[groups.length - 1];
  return new Set(start ? [start.key] : []);
}

function saveOpenTopicGroups(keys: string[]) {
  try {
    const saved = JSON.parse(localStorage.getItem("focusOpen") ?? "{}") as Record<string, string[]>;
    saved[focusCourse] = keys;
    localStorage.setItem("focusOpen", JSON.stringify(saved));
  } catch {
    // they just won't be remembered
  }
}

let topicGroupCount = 0;
let focusSearchFor = "";
const focusSearchClosed = new Set<string>();

function topicGroupBox(group: TopicGroup, open: boolean) {
  const box = document.createElement("section");
  box.className = "topic-group";
  box.classList.toggle("focus", group.focus);
  box.classList.toggle("open", open);
  const bodyId = `topic-group-${++topicGroupCount}`;

  const head = document.createElement("button");
  head.type = "button";
  head.className = "topic-group-head";
  head.setAttribute("aria-expanded", String(open));
  head.setAttribute("aria-controls", bodyId);
  const words = document.createElement("span");
  words.className = "topic-group-words";
  words.append(makeText("span", "topic-group-title", group.title), makeText("span", "topic-group-detail", group.detail));
  head.append(makeText("span", "topic-group-arrow", ""), words, makeText("span", "topic-group-count", String(group.topics.length + group.back.length)));
  head.addEventListener("click", () => {
    if (focusInput.value.trim()) {
      if (focusSearchClosed.has(group.key)) focusSearchClosed.delete(group.key);
      else focusSearchClosed.add(group.key);
    } else {
      const keys = new Set(openTopicGroupsNow());
      if (keys.has(group.key)) keys.delete(group.key);
      else keys.add(group.key);
      saveOpenTopicGroups([...keys]);
    }
    // keep this box where it is on screen while the ones above it open or close
    const top = head.getBoundingClientRect().top;
    drawFocusTopics();
    const again = [...focusList.querySelectorAll<HTMLElement>(".topic-group-head")].find((other) => other.dataset.group === group.key);
    if (again) {
      const app = again.closest<HTMLElement>(".app");
      if (app) app.scrollTop += again.getBoundingClientRect().top - top;
      again.focus({ preventScroll: true });
    }
  });
  head.dataset.group = group.key;
  box.dataset.group = group.key;
  box.append(head);

  // only the open ones draw their cards, so a long course stays quick
  if (open) {
    const body = document.createElement("div");
    body.className = "topic-group-body";
    body.id = bodyId;
    body.append(...group.topics.map(topicCard));
    if (group.back.length > 0) body.append(topicsBack(group.back));
    box.append(body);
  }
  return box;
}

// topics from an earlier section that this one went back over: a short row each, and the name
// opens the full card where it was first taught
const CAME_BACK = ["", "Came up again", "Practiced here", "Went further here"];

function topicsBack(back: TopicBack[]) {
  const list = document.createElement("div");
  list.className = "topic-back-list";
  list.append(makeText("p", "topic-back-title", "Back from earlier"));
  for (const { topic, seen, from } of back) {
    const row = document.createElement("div");
    row.className = "topic-back";
    const name = makeButton(topic.name, "topic-back-name", () => showTopicCard(topic));
    name.title = `Open ${topic.name} where it was first taught`;
    row.append(name, makeText("span", "topic-back-where", `first in ${from}`));
    const level = Math.max(...seen.map((each) => each.level));
    row.append(makeText("span", `topic-back-level level-${level}`, CAME_BACK[level] ?? ""));
    if (topic.starred) row.append(makeText("span", "topic-back-star", "★ Focusing"));
    if (topic.missed > 0) row.append(makeText("span", "topic-missed", `Missed ${topic.missed} on a test`));
    for (const each of seen) {
      if (each.at === null) continue;
      const at = each.at;
      const lecture = allLectures.find((other) => other.path === each.path);
      const time = makeButton(formatTime(at * 1000), "notes-time", () => hearMoment(each.path, at));
      if (lecture) time.title = `${lectureName(lecture)} at ${formatTime(at * 1000)}`;
      row.append(time);
    }
    list.append(row);
  }
  return list;
}

// opens a topic's box where it was first taught and brings its card into view
function showTopicCard(topic: CourseTopic) {
  const first = topic.appearances[0];
  if (!first) return;
  const home = topicGroupKey(first.path);
  if (focusInput.value.trim()) {
    focusSearchClosed.delete(home);
  } else {
    const keys = new Set(openTopicGroupsNow());
    keys.add(home);
    saveOpenTopicGroups([...keys]);
  }
  drawFocusTopics();
  const card = focusList.querySelector<HTMLElement>(`.topic-group[data-group="${CSS.escape(home)}"] .topic-card[data-topic="${CSS.escape(topic.key)}"]`);
  if (!card) return;
  const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  card.scrollIntoView({ block: "center", behavior: still ? "auto" : "smooth" });
  card.focus({ preventScroll: true });
  card.classList.remove("flash");
  void card.offsetWidth;
  card.classList.add("flash");
  setTimeout(() => card.classList.remove("flash"), 1600);
}

// what's open right now, from the page
function openTopicGroupsNow() {
  return [...focusList.querySelectorAll<HTMLElement>(".topic-group-head[aria-expanded='true']")].map((head) => head.dataset.group ?? "");
}

function recordedAt(path: string) {
  return allLectures.find((lecture) => lecture.path === path)?.recorded_at ?? 0;
}

function topicCard(topic: CourseTopic) {
  const card = document.createElement("article");
  card.className = "topic-card";
  card.classList.toggle("starred", topic.starred);
  card.dataset.topic = topic.key;
  // so "Back from earlier" can bring the keyboard here
  card.tabIndex = -1;

  const head = document.createElement("div");
  head.className = "topic-head";
  head.append(makeText("h2", "topic-name", topic.name));
  if (topic.missed > 0) head.append(makeText("span", "topic-missed", `Missed ${topic.missed} on a test`));
  const star = makeButton(topic.starred ? "★ Focusing" : "☆ Focus on this", "topic-star", async () => {
    star.disabled = true;
    try {
      await invoke("plugin:lecture-pro|star_topic", { course: focusCourse, key: topic.key, on: !topic.starred });
      topic.starred = !topic.starred;
      drawFocusTopics();
    } catch (error) {
      showToast(String(error), 4000);
      star.disabled = false;
    }
  });
  star.setAttribute("aria-pressed", String(topic.starred));
  head.append(star);

  // how far it's gone: three steps
  const level = document.createElement("div");
  level.className = "topic-level";
  const steps = document.createElement("span");
  steps.className = "topic-steps";
  steps.setAttribute("aria-hidden", "true");
  for (let step = 1; step <= 3; step++) steps.append(makeText("span", step <= topic.level ? "on" : "", ""));
  level.append(steps, makeText("span", "topic-level-word", LEVEL_WORDS[topic.level] ?? ""));
  const grew = topic.appearances.length > 1 && topic.appearances[topic.appearances.length - 1].level > topic.appearances[0].level;
  if (grew) level.append(makeText("span", "topic-grew", "Got harder over time"));

  // every lecture it came up in, oldest first
  const list = document.createElement("ol");
  list.className = "topic-path";
  for (const seen of topic.appearances) {
    const item = document.createElement("li");
    item.className = `level-${seen.level}`;
    const lecture = allLectures.find((other) => other.path === seen.path);
    item.append(
      makeText("span", "topic-path-level", LEVEL_WORDS[seen.level] ?? ""),
      makeText("span", "topic-path-lecture", lecture ? `${lectureName(lecture)} · ${shortDate(lecture)}` : "A lecture"),
    );
    if (seen.at !== null) {
      const at = seen.at;
      item.append(makeButton(formatTime(at * 1000), "notes-time", () => hearMoment(seen.path, at)));
    }
    list.append(item);
  }
  card.append(head, level, list);
  return card;
}

focusInput.addEventListener("input", drawFocusTopics);
document.querySelector<HTMLFormElement>("#focus-form")!.addEventListener("submit", (event) => event.preventDefault());

// --- dialogs: Close buttons, and a note inside for "not ready", since a toast would be under it ---

for (const close of document.querySelectorAll<HTMLButtonElement>("dialog [data-close]")) {
  close.addEventListener("click", () => close.closest("dialog")?.close());
}

function dialogNote(dialog: HTMLDialogElement, text: string) {
  let note = dialog.querySelector<HTMLElement>(".dialog-note");
  if (!note) {
    note = document.createElement("p");
    note.className = "dialog-note";
    note.setAttribute("role", "status");
    (dialog.querySelector(".pro-right, .share-left") ?? dialog).append(note);
  }
  note.textContent = text;
}

// --- ⌘K: search your lectures, or ask Lecture to do something (the asking is 1.1) ---

const assistant = document.querySelector<HTMLDialogElement>("#assistant")!;
const assistantInput = document.querySelector<HTMLInputElement>("#assistant-input")!;
const assistantAnswer = document.querySelector<HTMLElement>("#assistant-answer")!;

function openAssistant() {
  if (assistant.open || document.querySelector("dialog[open]")) return;
  assistantInput.value = "";
  assistantAnswer.hidden = true;
  assistant.showModal();
  assistantInput.focus();
}

document.addEventListener("keydown", (event) => {
  if (event.metaKey && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "k") {
    event.preventDefault();
    if (assistant.open) assistant.close();
    else openAssistant();
  }
});

// --- what you asked: Lecture works it out from your words, on the spot, with no AI model (so
// it's instant and never wrong about which lecture). it only does what the app can already do,
// shows its plan first, and asks twice before anything goes to the Trash ---

type AskPlan =
  | { kind: "move"; lectures: LectureSummary[]; to: Place }
  | { kind: "move-where"; lectures: LectureSummary[]; choices: Place[]; asked: string }
  | { kind: "delete"; lectures: LectureSummary[] }
  | { kind: "test"; lecture: LectureSummary | null; course: string | null }
  | { kind: "review"; course: string | null }
  | { kind: "study"; lecture: LectureSummary }
  | { kind: "open"; lecture: LectureSummary }
  | { kind: "focus"; topic: string }
  | { kind: "find"; query: string }
  // "check the flashcard on my screen", "is this right?"
  | { kind: "check" }
  | { kind: "unsure"; words: string };

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
// words that say "lectures" without saying which
const FILLER = new Set(["my", "the", "all", "of", "lecture", "lectures", "class", "classes", "recording", "recordings", "video", "videos", "ones", "one", "every", "each", "please", "from", "in", "that", "those", "these", "are", "were", "recorded", "i", "have", "called", "named"]);

function plainWords(text: string) {
  return text.toLowerCase().replace(/[“”"'’]/g, "").replace(/\s+/g, " ").trim();
}

// the start of a month you named, the last time it came around (October in December is this
// year's, October in March is last year's)
function monthStart(name: string) {
  // the whole word has to fit: going by three letters, "marketing" was March
  const month = name.length < 3 ? -1 : MONTHS.findIndex((full) => full.startsWith(name === "sept" ? "sep" : name));
  if (month < 0) return null;
  const now = new Date();
  const year = month > now.getMonth() ? now.getFullYear() - 1 : now.getFullYear();
  return new Date(year, month, 1);
}

// the course, unit or section you named, longest name first so "Unit 7" beats "7"
function placesNamed(words: string) {
  const found: Place[] = [];
  const sorted = [...places].sort((a, b) => b.name.length - a.name.length);
  let left = ` ${words} `;
  for (const place of sorted) {
    const name = plainWords(place.name);
    if (!name) continue;
    const at = left.indexOf(` ${name} `);
    if (at < 0) continue;
    found.push(place);
    left = `${left.slice(0, at)} ${left.slice(at + name.length + 2)}`;
  }
  return { found, left: left.trim() };
}

function inPlace(lecture: LectureSummary, place: Place) {
  return lecture.folder === place.path || (lecture.folder ?? "").startsWith(`${place.path}/`);
}

// which lectures "my 7.4 lectures", "lectures from before October", "untitled ones" means.
// null when it doesn't say which (so nothing happens to all of them by accident).
// strict: for deleting, where a word it can't place means it asks instead of guessing
function lecturesMeant(which: string, strict = false): LectureSummary[] | null {
  let words = plainWords(which);
  // "my 7.4 lectures except V1" used to be all of them, V1 too
  if (/\b(except|excluding|but not|besides|other than|apart from|not)\b/.test(words)) return null;
  if (meansOpenLecture(words)) {
    const open = lectureOnScreen();
    return open ? [open] : [];
  }
  let chosen = [...allLectures];
  let said = false;
  // "from before October" is before it, so the from is skipped
  const dates = [...words.matchAll(/\b(?:from\s+)?(before|until|older than|after|since|in|from|during)\s+([a-z]+)\b/g)].find((found) => monthStart(found[2]));
  const month = dates ? monthStart(dates[2]) : null;
  if (dates && month) {
    const start = month.getTime() / 1000;
    const end = new Date(month.getFullYear(), month.getMonth() + 1, 1).getTime() / 1000;
    const how = dates[1];
    chosen = chosen.filter((lecture) => {
      if (how === "before" || how === "until" || how === "older than") return lecture.recorded_at < start;
      if (how === "after") return lecture.recorded_at >= end;
      if (how === "since") return lecture.recorded_at >= start;
      return lecture.recorded_at >= start && lecture.recorded_at < end;
    });
    words = words.replace(dates[0], " ");
    said = true;
  }
  // days by the calendar, weeks from Monday. "last week" used to be the past 14 days, so it took
  // this week's lectures too
  const midnight = (daysAgo: number) => {
    const date = new Date();
    return new Date(date.getFullYear(), date.getMonth(), date.getDate() - daysAgo).getTime() / 1000;
  };
  const sinceMonday = (new Date().getDay() + 6) % 7;
  const recent: [RegExp, number, number][] = [
    [/\btodays?\b/, midnight(0), Infinity],
    [/\byesterdays?\b/, midnight(1), midnight(0)],
    [/\bthis weeks?\b/, midnight(sinceMonday), Infinity],
    [/\blast weeks?\b/, midnight(sinceMonday + 7), midnight(sinceMonday)],
    [/\b(?:last|past) (?:7|seven) days\b|\bpast week\b/, midnight(7), Infinity],
    [/\b(?:last|past) (?:2|two) weeks\b/, midnight(14), Infinity],
  ];
  for (const [pattern, from, to] of recent) {
    if (!pattern.test(words)) continue;
    chosen = chosen.filter((lecture) => lecture.recorded_at >= from && lecture.recorded_at < to);
    words = words.replace(pattern, " ");
    said = true;
  }
  if (/\buntitled\b|\bwithout a name\b|\bunnamed\b/.test(words)) {
    chosen = chosen.filter((lecture) => !lecture.title);
    words = words.replace(/\buntitled\b|\bwithout a name\b|\bunnamed\b/, " ");
    said = true;
  }
  const named = placesNamed(words.replace(/\s+/g, " ").trim());
  if (named.found.length > 0) {
    chosen = chosen.filter((lecture) => named.found.some((place) => inPlace(lecture, place)));
    words = named.left;
    said = true;
  }
  const rest = words
    .split(" ")
    .filter((word) => word && !FILLER.has(word))
    .join(" ");
  if (rest) {
    // what's left is part of a lecture's name, like "6.1.v2"
    const byName = chosen.filter((lecture) => plainWords(lectureName(lecture)).includes(rest));
    if (byName.length === 0 && !said) return [];
    if (byName.length === 0 && strict) return null;
    if (byName.length > 0) chosen = byName;
    said = true;
  }
  if (!said && !/\b(all|everything|every)\b/.test(plainWords(which))) return null;
  return chosen;
}

// "this lecture", "this one", "it": the lecture you're looking at
function meansOpenLecture(words: string) {
  return /^(?:this|that|it|the current|current|the open|this current)(?:\s+(?:lecture|one|class|recording|video))?$/.test(plainWords(words));
}

function lectureOnScreen() {
  const showing = page === "lectures" && !playback.hidden && coursePage.hidden && setup.hidden;
  return showing && currentPath ? allLectures.find((lecture) => lecture.path === currentPath) ?? null : null;
}

// the folder you meant: "Unit 7.1", "my calculus 2 folder, Unit 7.1", "7.1 in Calculus 2". by its
// name, and the folders it's in if you named them. close counts too when nothing's exact:
// "unit 6.1" finds a folder called 6.1, "calculus2" finds Calculus 2
function placesForTarget(target: string): Place[] {
  const clean = (words: string) =>
    plainWords(words)
      .replace(/^(?:to|in|into)\s+/, "")
      .replace(/^(?:the|my)\s+/, "")
      .replace(/\s+(?:folder|course|section)$/, "")
      .trim();
  const whole = clean(target);
  if (!whole) return [];
  const loose = (name: string) => name.replace(/^(?:unit|section|chapter|ch|module|week)\s*/, "").replace(/\s+/g, "");
  const named = (name: string, part: string, strict: boolean) => {
    const plain = plainWords(name);
    return strict ? plain === part : plain.replace(/\s+/g, "") === part.replace(/\s+/g, "") || loose(plain) === loose(part);
  };
  // the whole thing as one name first (a folder can have "in" or a comma in its name), then
  // split into the folder and the ones it's in: "calculus 2, unit 7.1" names the folder last,
  // "6.1 in calculus 2" first, so both ways round
  const split = whole.split(/\s*(?:,|›|>|\/|\bin\b|\binside\b|\bunder\b)\s*/).map(clean).filter(Boolean);
  for (const parts of [[whole], split, [...split].reverse()]) {
    for (const strict of [true, false]) {
      const found = places.filter((place) => {
        const above = place.path.split("/").slice(0, -1);
        if (!named(place.name, parts[parts.length - 1], strict)) return false;
        return parts.slice(0, -1).every((part) => above.some((name) => named(name, part, false)));
      });
      if (found.length > 0) return found;
    }
  }
  return [];
}

// "can you move…", "please put…", "i want to delete…": the asking part off, so what's left is
// what to do
function withoutAsking(text: string) {
  let left = text.trim();
  const front = [
    /^(?:hey|hi|ok|okay|so|um|yo)\b[,\s]*/i,
    /^(?:can|could|would|will) (?:you|u)\s+/i,
    /^(?:please|pls|plz)\b[,\s]*/i,
    /^i(?:'d| would)? (?:want|need|like) (?:you )?to\s+/i,
    /^i'?d like (?:you )?to\s+/i,
  ];
  for (let changed = true; changed; ) {
    changed = false;
    for (const pattern of front) {
      const next = left.replace(pattern, "");
      if (next !== left) {
        left = next;
        changed = true;
      }
    }
  }
  return left.replace(/[,\s]+(?:please|pls|for me|thanks|thank you)$/i, "").trim();
}

function lectureNamed(words: string) {
  const wanted = plainWords(words).replace(/^(the|my)\s+/, "").replace(/\s+(lecture|class|recording)$/, "");
  if (!wanted) return null;
  return allLectures.find((lecture) => plainWords(lectureName(lecture)) === wanted) ?? allLectures.find((lecture) => plainWords(lectureName(lecture)).includes(wanted)) ?? null;
}

function courseNamed(words: string) {
  const { found } = placesNamed(plainWords(words));
  return found.find((place) => place.course)?.path ?? found[0]?.path.split("/")[0] ?? null;
}

function understand(asked: string): AskPlan {
  const text = withoutAsking(asked.trim().replace(/[.?!]+$/, "")).replace(/[.?!]+$/, "");
  const lower = plainWords(text);
  let match: RegExpMatchArray | null;

  // checking what's on the screen: "check this card", "can you check the flashcard on my
  // screen", "is this answer right". not "check my 7.4 lectures"
  const asksToCheck =
    /^(?:hey |ok |so )?(?:can you |could you |would you |please |pls |can u )?(?:check|verify|double[ -]?check|fact[ -]?check)\b/.test(lower) ||
    /\b(?:is|are) (?:this|that|it|these|the answer|this answer|that answer|the card|this card|this flashcard|the flashcard|this question|the question)(?: \w+){0,3} (?:right|correct|wrong|true|accurate|legit|ok|okay)\b/.test(lower);
  if (asksToCheck && !/\b(lectures?|folders?|courses?|recordings?|notes)\b/.test(lower)) return { kind: "check" };

  // "to" before "in": "move my lectures in 7.4 to Unit 7" goes to Unit 7
  if ((match = text.match(/^(?:put|move|file|drag)\s+(.+?)\s+(?:into|to)\s+(.+)$/i) ?? text.match(/^(?:put|move|file|drag)\s+(.+?)\s+(?:under|inside|in)\s+(.+)$/i))) {
    if (meansOpenLecture(match[1]) && !lectureOnScreen()) {
      return { kind: "unsure", words: "Open the lecture you want to move first, or say its name, like “move 7.2.V1 to Unit 7.1”." };
    }
    const lectures = lecturesMeant(match[1]);
    if (!lectures) return { kind: "unsure", words: "Which lectures? Try “put my 7.4 lectures in Unit 7”." };
    const choices = placesForTarget(match[2]);
    if (choices.length === 0) return { kind: "unsure", words: `There's no course or folder called “${match[2]}”. Make it with New folder first, then ask again.` };
    // two Unit 7s in different courses: the one in the same course as the lectures
    const sameCourse = choices.filter((place) => lectures.every((lecture) => (lecture.folder ?? "").split("/")[0] === place.path.split("/")[0]));
    const picked = sameCourse.length === 1 ? sameCourse : choices;
    if (picked.length > 1) return { kind: "move-where", lectures, choices: picked, asked: match[2] };
    return { kind: "move", lectures, to: picked[0] };
  }
  // "move this lecture" with nowhere to go
  if (/^(?:put|move|file|drag)\b/i.test(text)) return { kind: "unsure", words: "Where to? Try “move this lecture to Unit 7.1”." };
  if ((match = text.match(/^(?:delete|remove|trash|get rid of|throw out|throw away)\s+(.+)$/i))) {
    if (meansOpenLecture(match[1]) && !lectureOnScreen()) {
      return { kind: "unsure", words: "Open the lecture you want to delete first, or say its name." };
    }
    const lectures = lecturesMeant(match[1], true);
    if (!lectures) return { kind: "unsure", words: "I'm not sure which ones you mean, so nothing was deleted. Try “delete lectures from before October”, or a lecture's name." };
    return { kind: "delete", lectures };
  }
  if ((match = lower.match(/practice (?:test|exam|quiz)(?:\s+(?:for|on|about|from|over)\s+(.+))?/))) {
    const about = match[1] ?? "";
    const lecture = about ? lectureNamed(about) : null;
    return { kind: "test", lecture, course: lecture ? null : courseNamed(about) };
  }
  if (/\b(review|quiz me|flashcards|cards)\b/.test(lower) && !/\b(what|when|where|why|how)\b/.test(lower)) {
    const study = lower.match(/^(?:study|flip through|go over)\s+(.+?)(?:\s+(?:flash)?cards)?$/);
    const lecture = study ? lectureNamed(study[1]) : null;
    if (lecture) return { kind: "study", lecture };
    return { kind: "review", course: courseNamed(lower) };
  }
  if ((match = lower.match(/^(?:i (?:struggle|am struggling|need help) with|focus on|help me with|im stuck on|i'm stuck on)\s+(.+)$/))) {
    return { kind: "focus", topic: match[1] };
  }
  if ((match = lower.match(/^(?:open|play|show me|show|go to)\s+(.+)$/))) {
    const lecture = lectureNamed(match[1]);
    if (lecture) return { kind: "open", lecture };
  }
  if ((match = lower.match(/^(?:what|when|where)\s+did\s+(?:he|she|they|the professor|my professor|the prof|prof)\s+(?:say|said|talk|mention|cover|go over)(?:\s+(?:about|on))?\s+(.+)$/))) {
    return { kind: "find", query: match[1].replace(/^(the|a|an)\s+/, "") };
  }
  if ((match = lower.match(/^(?:find|search for|search|look for|where is)\s+(.+)$/))) return { kind: "find", query: match[1] };
  // anything else is searched for, the way ⌘K always worked
  return { kind: "find", query: text };
}

function askList(lectures: LectureSummary[]) {
  const list = document.createElement("ul");
  list.className = "ask-list";
  for (const lecture of lectures.slice(0, 6)) list.append(makeText("li", "", `${lectureName(lecture)} · ${shortDate(lecture)}`));
  if (lectures.length > 6) list.append(makeText("li", "ask-more", `and ${lectures.length - 6} more`));
  return list;
}

function showAnswer(...parts: Node[]) {
  assistantAnswer.replaceChildren(...parts);
  assistantAnswer.hidden = false;
}

function askLines(title: string, more?: string) {
  const parts: Node[] = [makeText("p", "ask-title", title)];
  if (more) parts.push(makeText("p", "assistant-later", more));
  return parts;
}

function searchButton(text: string) {
  return makeButton(`Search your lectures for “${text}”`, "assistant-search", () => {
    assistant.close();
    if (layout.classList.contains("collapsed")) setSidebarHidden(false);
    searchInput.value = text;
    searchInput.dispatchEvent(new Event("input"));
    searchInput.focus();
  });
}

function answerAssistant(query: string) {
  const text = query.trim();
  if (!text) {
    assistantAnswer.hidden = true;
    return;
  }
  const plan = understand(text);
  // asking Lecture to do things is Pro. searching has always been for everyone
  if (!proOn() && plan.kind !== "find" && plan.kind !== "open") {
    showAnswer(
      searchButton(text),
      makeText("p", "assistant-later", "Asking Lecture to move, delete or study things for you comes with Lecture Pro. Nothing was changed."),
      makeButton("See what Pro adds", "study-button", () => {
        assistant.close();
        openPro();
      }),
    );
    return;
  }
  showPlan(plan, text);
}

function showPlan(plan: AskPlan, text: string) {
  const cancel = () => makeButton("Cancel", "study-button", () => assistant.close());
  const buttons = (...items: HTMLElement[]) => {
    const row = document.createElement("div");
    row.className = "ask-buttons";
    row.append(...items);
    return row;
  };
  switch (plan.kind) {
    case "unsure":
      return showAnswer(...askLines(plan.words), searchButton(text));
    case "find":
      return showFind(plan.query);
    case "check":
      return showCheck();
    case "open":
      return showAnswer(
        ...askLines(`Open ${lectureName(plan.lecture)}`),
        buttons(makeButton("Open it", "study-button primary", () => {
          assistant.close();
          openFromList(plan.lecture.path);
        }), cancel()),
      );
    case "study":
      return showAnswer(
        ...askLines(`Study the flashcards from ${lectureName(plan.lecture)}`),
        buttons(makeButton("Study them", "study-button primary", () => {
          assistant.close();
          setPage("cards");
          studyDeck(plan.lecture);
        }), cancel()),
      );
    case "review": {
      const course = plan.course ? places.find((place) => place.path === plan.course)?.name : null;
      return showAnswer(
        ...askLines(course ? `Review today's flashcards from ${course}` : "Review today's flashcards", "The ones you miss come back sooner."),
        buttons(makeButton("Start reviewing", "study-button primary", () => {
          assistant.close();
          deckCourse = plan.course ?? "";
          setPage("cards");
          startReview();
        }), cancel()),
      );
    }
    case "test": {
      const about = plan.lecture ? lectureName(plan.lecture) : plan.course ? places.find((place) => place.path === plan.course)?.name ?? plan.course : "your next exam";
      return showAnswer(
        ...askLines(`Make a practice test on ${about}`, "You'll pick how many questions and which kinds before it starts."),
        buttons(makeButton("Set it up", "study-button primary", () => {
          assistant.close();
          if (plan.lecture) return openTests("one", plan.lecture.path);
          openTests("exam", undefined, plan.course);
        }), cancel()),
      );
    }
    case "focus":
      return showAnswer(
        ...askLines(`Find “${plan.topic}” in your Focus topics`, "Star it there and practice tests ask about it first."),
        buttons(makeButton("Show me", "study-button primary", () => {
          assistant.close();
          setPage("focus");
          focusInput.value = plan.topic;
          focusInput.dispatchEvent(new Event("input"));
        }), cancel()),
      );
    case "move-where":
      return showAnswer(
        ...askLines(`There's more than one “${plan.asked}”. Which one?`),
        askList(plan.lectures),
        buttons(...plan.choices.map((place) => makeButton(placeLabel(place.path), "study-button", () => showPlan({ kind: "move", lectures: plan.lectures, to: place }, text))), cancel()),
      );
    case "move": {
      const moving = plan.lectures.filter((lecture) => lecture.folder !== plan.to.path);
      if (moving.length === 0) {
        return showAnswer(...askLines(plan.lectures.length === 0 ? "No lectures match that." : `${plan.lectures.length === 1 ? "It's" : "They're all"} already in ${placeLabel(plan.to.path)}.`));
      }
      return showAnswer(
        ...askLines(`Move ${countOf(moving.length, "lecture")} to ${placeLabel(plan.to.path)}`),
        askList(moving),
        buttons(makeButton(moving.length === 1 ? "Move it" : "Move them", "study-button primary", () => doMove(moving, plan.to)), cancel()),
      );
    }
    case "delete": {
      if (plan.lectures.length === 0) return showAnswer(...askLines("No lectures match that, so nothing was deleted."));
      const first = makeButton(`Move ${countOf(plan.lectures.length, "lecture")} to the Trash`, "study-button danger", () => {
        // the second press is the one that does it
        showAnswer(
          ...askLines(
            plan.lectures.length === 1
              ? "Sure? This lecture goes to the Trash, with its notes and flashcards."
              : `Sure? All ${plan.lectures.length} go to the Trash, with their notes and flashcards.`,
            plan.lectures.length === 1
              ? "You can put the recording back from the Trash in Finder, but its notes and flashcards would need making again."
              : "You can put the recordings back from the Trash in Finder, but their notes and flashcards would need making again.",
          ),
          askList(plan.lectures),
          buttons(makeButton("Yes, move them to the Trash", "study-button danger", () => doDelete(plan.lectures)), cancel()),
        );
      });
      return showAnswer(...askLines(`Delete ${countOf(plan.lectures.length, "lecture")}`), askList(plan.lectures), buttons(first, cancel()));
    }
  }
}

// the card or question on the screen right now, for ⌘K. "unanswered": a test question you
// haven't answered (checking it would give the answer away)
function onScreen(): CheckTarget | "unanswered" | null {
  if (page === "cards" && reviewing && reviewRun && reviewRun.at < reviewRun.cards.length) {
    const card = reviewRun.cards[reviewRun.at];
    return { kind: "card", path: card.path, card };
  }
  if (page === "cards" && studying && studyMode === "flip" && deck && currentPath && deck[cardNumber]) {
    return { kind: "card", path: currentPath, card: deck[cardNumber] };
  }
  if (page === "tests" && testRun && !showingResults) {
    const index = testRun.at;
    if (!testRun.answers[index].checked) return "unanswered";
    return { kind: "question", path: testRun.questions[index].path, question: testRun.questions[index] };
  }
  if (view === "cards" && currentPath && railCardOpen && deck?.includes(railCardOpen)) {
    return { kind: "card", path: currentPath, card: railCardOpen };
  }
  return null;
}

function showCheck() {
  const target = onScreen();
  if (target === "unanswered") {
    return showAnswer(...askLines("Answer this question first, then ask me to check it.", "Checking it shows the answer, so it waits until you've had a go."));
  }
  if (!target) {
    return showAnswer(
      ...askLines("Open a flashcard or a practice question first.", "Then ask me to check it, and I'll work it out again on my own and compare it with the answer."),
    );
  }
  const asked = target.kind === "card" ? target.card.front : target.question.question;
  const what = target.kind === "card" ? "card" : "question";
  const title = makeText("p", "ask-title", `Checking the ${what}: `);
  title.append(...cardText(asked, target.path));
  const status = makeText("p", "assistant-later", "Working it out again on its own, then comparing it with the answer…");
  showAnswer(title, status);
  startCheck(target, (state) => {
    if (!assistant.open || !status.isConnected) return;
    if (state.state === "checking") {
      status.textContent = state.when === "now" ? "Working it out again on its own, then comparing it with the answer…" : `${(waitingFor[state.when] ?? "Will check it soon").replace("suggest a name", "check it")}.`;
    } else if (state.state === "waiting") {
      status.textContent = `${(waitingFor[state.why] ?? "Will check it soon").replace("suggest a name", "check it")}.`;
    } else if (state.state === "failed") {
      status.textContent = state.why;
    } else {
      showAnswer(...checkAnswerParts(target, state.verdict));
    }
  });
}

// how a check came out, in words, for ⌘K
function checkAnswerParts(target: CheckTarget, verdict: CheckVerdict): Node[] {
  const what = target.kind === "card" ? "card" : "question";
  const parts: Node[] = [];
  const line = (className: string, ...nodes: (Node | string)[]) => {
    const paragraph = document.createElement("p");
    paragraph.className = className;
    paragraph.append(...nodes);
    parts.push(paragraph);
  };
  if (verdict.wrong) {
    line("ask-title", `This ${what} looks wrong, and I couldn't find the right answer.`);
    if (verdict.note) line("assistant-later", ...noteText(verdict.note));
    line("assistant-later", "It's marked so you know to double-check it. Hearing that part of class can help.");
  } else if (verdict.answer && !verdict.was && verdict.question) {
    // only the question had a misheard word
    line("ask-title", `The answer is right, but the ${what} had a misheard word, so I fixed it.`);
    line("check-said", "It said: ", ...cardText(verdict.asked ?? ""));
    line("check-right", "Now it says: ", ...cardText(verdict.question));
    if (verdict.note) line("assistant-later", ...noteText(verdict.note));
  } else if (verdict.answer && verdict.was) {
    line("ask-title", `The answer was wrong, so I fixed the ${what}.`);
    line("check-said", "The class said: ", ...cardText(verdict.was));
    line("check-right", "The right answer: ", ...cardText(verdict.answer));
    if (verdict.question) line("check-said", "The question had a misheard word too, so it now says ", ...cardText(verdict.question));
    if (verdict.note) line("assistant-later", ...noteText(verdict.note));
    const fixedAnswer = verdict.answer;
    const fixedTarget: CheckTarget =
      target.kind === "card"
        ? { kind: "card", path: target.path, card: { ...target.card, front: verdict.question ?? target.card.front, back: fixedAnswer, checked: checkedFrom(verdict) } }
        : { kind: "question", path: target.path, question: { ...target.question, question: verdict.question ?? target.question.question, answer: fixedAnswer, checked: checkedFrom(verdict) } };
    const keep = makeButton("Keep the class's answer", "study-button", async () => {
      keep.disabled = true;
      if (await keepClassAnswer(fixedTarget)) showAnswer(...askLines("Put the class's answer back.", "The checker leaves it alone from now on."));
      else keep.disabled = false;
    });
    const row = document.createElement("div");
    row.className = "ask-buttons";
    row.append(makeButton("Done", "study-button primary", () => assistant.close()), keep);
    parts.push(row);
  } else if (verdict.unsure) {
    line("ask-title", `I couldn't settle this ${what} either way.`);
    if (verdict.note) line("assistant-later", ...noteText(verdict.note));
    if (verdict.thought) line("assistant-later", "Working it out on my own, I got ", ...cardText(verdict.thought));
  } else {
    line("ask-title", `This ${what} is right.`);
    line("assistant-later", ...noteText(verdict.note || "Worked out again on its own, it came to the same answer."));
  }
  return parts;
}

async function showFind(query: string) {
  showAnswer(searchButton(query));
  let hits: SearchHit[] = [];
  try {
    hits = (await invoke<SearchHit[] | null>("search_lectures", { query })) ?? [];
  } catch {
    return;
  }
  if (!assistant.open || hits.length === 0) {
    if (assistant.open) showAnswer(...askLines(`Nothing was said about “${query}” in your lectures.`));
    return;
  }
  const list = document.createElement("div");
  list.className = "ask-hits";
  for (const hit of hits.slice(0, 5)) {
    const lecture = allLectures.find((other) => other.path === hit.path);
    const button = document.createElement("button");
    button.type = "button";
    button.className = "ask-hit";
    button.append(makeText("span", "ask-hit-where", `${lecture ? lectureName(lecture) : "A lecture"} at ${formatTime(hit.start_ms)}`), makeText("span", "ask-hit-text", hit.text));
    button.addEventListener("click", () => {
      assistant.close();
      hearMoment(hit.path, Math.floor(hit.start_ms / 1000));
    });
    list.append(button);
  }
  showAnswer(...askLines(`Where “${query}” came up`), list, searchButton(query));
}

async function doMove(lectures: LectureSummary[], to: Place) {
  const back = new Map<string, string | null>();
  let moved = 0;
  let later = 0;
  const failed: string[] = [];
  for (const lecture of lectures) {
    // still transcribing: it moves when it's done
    if (moveWhenDone(lecture.path, to.path)) {
      later++;
      continue;
    }
    try {
      const newPath = await moveLectureFile(lecture.path, to.path);
      back.set(newPath, lecture.folder);
      if (currentPath === lecture.path) await openLecture(newPath);
      moved++;
    } catch (error) {
      failed.push(`${lectureName(lecture)}: ${error}`);
    }
  }
  closedFolders.delete(to.path);
  saveClosedFolders();
  await refreshLectureList();
  const parts = askLines(
    moved === 0 ? "Nothing moved yet." : `Moved ${countOf(moved, "lecture")} to ${placeLabel(to.path)}.`,
    [later > 0 ? `${moved > 0 ? `${later} more` : countOf(later, "lecture")} will move when ${later === 1 ? "it's" : "they're"} done transcribing.` : "", ...failed].filter(Boolean).join(" ") || undefined,
  );
  if (back.size > 0) {
    parts.push(
      makeButton("Undo", "study-button", async () => {
        for (const [path, folder] of back) {
          try {
            const original = await moveLectureFile(path, folder);
            if (currentPath === path) await openLecture(original);
          } catch {
            // one that moved again since stays where it is
          }
        }
        await refreshLectureList();
        showAnswer(...askLines(back.size === 1 ? "Put back where it was." : "Put back where they were."));
      }),
    );
  }
  showAnswer(...parts);
}

async function doDelete(lectures: LectureSummary[]) {
  let deleted = 0;
  const skipped: string[] = [];
  for (const lecture of lectures) {
    if (busyLectures.has(lecture.path)) {
      skipped.push(lectureName(lecture));
      continue;
    }
    try {
      await invoke("delete_lecture", { path: lecture.path });
      if (currentPath === lecture.path) forgetOpenLecture();
      deleted++;
    } catch (error) {
      skipped.push(`${lectureName(lecture)} (${error})`);
    }
  }
  await refreshLectureList();
  showAnswer(
    ...askLines(
      deleted === 0 ? "Nothing was deleted." : `Moved ${countOf(deleted, "lecture")} to the Trash. You can put ${deleted === 1 ? "it" : "them"} back from the Trash in Finder.`,
      skipped.length > 0 ? `Left alone, still transcribing or couldn't be moved: ${skipped.join(", ")}.` : undefined,
    ),
  );
}

document.querySelector<HTMLFormElement>("#assistant-form")!.addEventListener("submit", (event) => {
  // the form would close the dialog
  event.preventDefault();
  answerAssistant(assistantInput.value);
});

for (const example of document.querySelectorAll<HTMLButtonElement>("#assistant-examples button")) {
  example.addEventListener("click", () => {
    assistantInput.value = example.textContent ?? "";
    answerAssistant(assistantInput.value);
  });
}

// click outside the box closes it
assistant.addEventListener("click", (event) => {
  if (event.target === assistant) assistant.close();
});

// --- sharing a deck: a page anyone can open (one .html file with the cards and the notes,
// for AirDrop, Messages or email), or a file for a classmate's Lecture (coming). the
// recording and the transcript never go, it's your professor's lecture ---

const shareDialog = document.querySelector<HTMLDialogElement>("#share-dialog")!;
const shareCardsBox = document.querySelector<HTMLInputElement>("#share-cards")!;
const shareNotesBox = document.querySelector<HTMLInputElement>("#share-notes")!;
const shareGo = document.querySelector<HTMLButtonElement>("#share-go")!;
const shareSoon = document.querySelector<HTMLElement>("#share-soon")!;
let sharing: { path: string; title: string; where: string; cards: Card[]; notes: string | null } | null = null;

function openShare() {
  const lecture = allLectures.find((other) => other.path === currentPath);
  if (!lecture || !deck) return;
  const course = lecture.folder?.split("/")[0];
  // the notes in the style you're reading, or the other one if that's all there is
  const notes = notesFor(noteStyle) ?? notesFor(noteStyle === "short" ? "step-by-step" : "short");
  sharing = { path: lecture.path, title: lectureName(lecture), where: course ?? "", cards: [...deck], notes };
  document.querySelector("#share-title")!.textContent = sharing.title;
  document.querySelector("#share-cards-label")!.textContent = deck.length === 1 ? "1 flashcard" : `${deck.length} flashcards`;
  shareNotesBox.disabled = !notes;
  shareNotesBox.checked = Boolean(notes);
  document.querySelector("#share-notes-label")!.textContent = notes ? "Notes" : "Notes (none written yet)";
  shareCardsBox.checked = true;
  document.querySelector("#share-preview-where")!.textContent = `${course ? `${course} · ` : ""}${deck.length === 1 ? "1 flashcard" : `${deck.length} flashcards`}`;
  document.querySelector("#share-preview-title")!.textContent = sharing.title;
  document.querySelector("#share-preview-question")!.replaceChildren(...cardText(deck[0].front));
  document.querySelector("#share-preview-count")!.textContent = `Tap to see the answer · 1 of ${deck.length}`;
  pickShareHow(0);
  shareDialog.querySelector(".dialog-note")?.remove();
  shareDialog.showModal();
}

const shareHow = [...document.querySelectorAll<HTMLButtonElement>(".share-how button")];

function pickShareHow(index: number) {
  shareHow.forEach((button, at) => button.setAttribute("aria-checked", String(at === index)));
  shareGo.textContent = index === 0 ? "Save the page" : "Save the file";
  shareSoon.hidden = index === 0;
  shareDialog.querySelector(".dialog-note")?.remove();
}

shareHow.forEach((button, index) => button.addEventListener("click", () => pickShareHow(index)));

// the times in notes and on cards play the recording, which doesn't go along
function withoutTimes(nodes: Node[]) {
  for (const node of nodes) {
    if (node instanceof Element) for (const time of node.querySelectorAll(".notes-time")) time.remove();
  }
  return nodes.filter((node) => !(node instanceof Element && node.classList.contains("notes-time")));
}

// one page, everything in it, that works offline in any browser. built as a document (not by
// gluing strings), so what's in a card can't turn into code. it has to work with no JavaScript
// at all: an iPhone opens a page sent by Messages, Mail or AirDrop in a preview that doesn't run
// any (Dec 18, nothing could be flipped). so each card is a <details> you tap open, and the
// script only adds one-card-at-a-time where it can run
function sharedPage(title: string, where: string, cards: Card[], notes: string | null) {
  const page = document.implementation.createHTMLDocument(title);
  const head = page.head;
  const meta = (attributes: Record<string, string>) => {
    const tag = page.createElement("meta");
    for (const [name, value] of Object.entries(attributes)) tag.setAttribute(name, value);
    head.append(tag);
  };
  meta({ charset: "utf-8" });
  meta({ name: "viewport", content: "width=device-width, initial-scale=1" });
  meta({ name: "color-scheme", content: "light dark" });
  const style = page.createElement("style");
  style.textContent = SHARED_PAGE_STYLE;
  head.append(style);

  const body = page.body;
  const main = page.createElement("main");
  const top = page.createElement("header");
  if (where) top.append(Object.assign(page.createElement("p"), { className: "where", textContent: where }));
  top.append(Object.assign(page.createElement("h1"), { textContent: title }));
  main.append(top);

  if (cards.length > 0) {
    const section = page.createElement("section");
    section.className = "deck";
    const bar = page.createElement("div");
    bar.className = "bar";
    bar.append(
      Object.assign(page.createElement("h2"), { textContent: "Flashcards" }),
      Object.assign(page.createElement("span"), { id: "count", textContent: cards.length === 1 ? "1 card" : `${cards.length} cards` }),
      Object.assign(page.createElement("button"), { id: "all", type: "button", textContent: "See them all" }),
    );
    section.append(bar);
    const list = page.createElement("div");
    list.className = "cards";
    cards.forEach((card, index) => {
      const item = page.createElement("details");
      item.className = "card";
      const front = page.createElement("summary");
      front.append(
        Object.assign(page.createElement("small"), { textContent: `Question ${index + 1}` }),
        Object.assign(page.createElement("span"), { className: "front" }),
        Object.assign(page.createElement("span"), { className: "hint", textContent: "Tap to see the answer" }),
      );
      front.querySelector(".front")!.append(...withoutTimes(cardText(card.front)).map((node) => page.importNode(node, true)));
      const back = page.createElement("div");
      back.className = "back";
      back.append(Object.assign(page.createElement("small"), { textContent: "Answer" }), ...withoutTimes(cardText(card.back)).map((node) => page.importNode(node, true)));
      item.append(front, back);
      list.append(item);
    });
    section.append(list);
    const nav = page.createElement("div");
    nav.className = "nav";
    nav.append(
      Object.assign(page.createElement("button"), { id: "back", type: "button", textContent: "← Back" }),
      Object.assign(page.createElement("button"), { id: "flip", type: "button", textContent: "Flip" }),
      Object.assign(page.createElement("button"), { id: "next", type: "button", textContent: "Next →" }),
    );
    section.append(nav);
    // with no JavaScript, a phone preview might not open the cards either: every answer, in
    // order, at the end of the deck. a browser that runs the script never shows it
    const key = page.createElement("noscript");
    const keyBox = page.createElement("div");
    keyBox.className = "key";
    keyBox.append(Object.assign(page.createElement("h3"), { textContent: "Answer key" }));
    const answers = page.createElement("ol");
    for (const card of cards) {
      const line = page.createElement("li");
      line.append(...withoutTimes(cardText(card.back)).map((node) => page.importNode(node, true)));
      answers.append(line);
    }
    keyBox.append(answers);
    key.append(keyBox);
    section.append(key);
    main.append(section);
  }

  if (notes) {
    const section = page.createElement("section");
    section.className = "notes";
    section.append(Object.assign(page.createElement("h2"), { textContent: "Notes" }));
    for (const part of withoutTimes(buildNotes(notes))) section.append(page.importNode(part, true));
    main.append(section);
  }

  const footer = page.createElement("footer");
  const link = page.createElement("a");
  link.href = "https://emberlinesoftworks.com";
  link.textContent = "Lecture";
  footer.append("Made with ", link, ". Record class, get cards like these. Made by AI from the lecture, so it can get things wrong.");
  main.append(footer);
  body.append(main);
  if (cards.length > 0) {
    const script = page.createElement("script");
    script.textContent = SHARED_PAGE_SCRIPT;
    body.append(script);
  }
  return `<!DOCTYPE html>\n${page.documentElement.outerHTML}`;
}

// what the shared page looks like: Lecture's colors, light or dark like the phone it's on
const SHARED_PAGE_STYLE = `
:root { --bg: #f6f7fa; --card: #ffffff; --line: #dde1ea; --text: #161a22; --muted: #5d6474; --accent: #c4501a; }
@media (prefers-color-scheme: dark) { :root { --bg: #11141b; --card: #1a1e28; --line: #2c3241; --text: #eef0f5; --muted: #9aa2b4; --accent: #f07a3c; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--text); font: 16px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
main { max-width: 720px; margin: 0 auto; padding: 32px 20px 48px; }
.where { margin: 0 0 4px; color: var(--accent); font-weight: 700; font-size: 14px; }
h1 { margin: 0 0 24px; font-size: 28px; line-height: 1.2; }
h2 { margin: 0; font-size: 18px; }
.bar { display: flex; align-items: center; gap: 12px; margin-bottom: 12px; }
#count { color: var(--muted); font-size: 14px; margin-right: auto; }
button { font: inherit; color: inherit; }
#all, .nav button { padding: 8px 16px; border: 1px solid var(--line); border-radius: 999px; background: var(--card); cursor: pointer; }
/* the buttons only do anything with the script running: hidden until it does */
#all, .nav { display: none; }
.js #all { display: inline-block; }
.js .nav { display: flex; justify-content: center; gap: 10px; margin-top: 14px; }
.js.all .nav { display: none; }
.nav button:disabled { opacity: 0.4; cursor: default; }
#flip { background: var(--accent); border-color: var(--accent); color: #fff; font-weight: 700; }
.card { display: block; margin-bottom: 12px; border: 1px solid var(--line); border-radius: 20px; background: var(--card); font-size: 19px; line-height: 1.45; }
.card summary { display: block; list-style: none; padding: 22px 22px 18px; cursor: pointer; -webkit-tap-highlight-color: transparent; }
.card summary::-webkit-details-marker { display: none; }
.card summary::marker { content: ""; }
.card small { display: block; margin-bottom: 8px; color: var(--accent); font-size: 13px; font-weight: 700; }
.card .front { display: block; }
.card .hint { display: block; margin-top: 12px; color: var(--muted); font-size: 13px; }
.card[open] .hint { display: none; }
.card .back { margin: 0 22px; padding: 14px 0 20px; border-top: 1px solid var(--line); }
.card[hidden] { display: none; }
/* one card at a time, with the script: big and centered, like a flashcard */
.js:not(.all) .card { min-height: 220px; text-align: center; font-size: 22px; margin-bottom: 0; }
.js:not(.all) .card summary { padding-top: 32px; }
.key { margin-top: 28px; padding: 18px 22px; border: 1px solid var(--line); border-radius: 20px; background: var(--card); }
.key h3 { margin: 0 0 8px; font-size: 16px; }
.key ol { margin: 0; padding-left: 22px; }
.key li { margin: 8px 0; }
.notes { margin-top: 40px; }
.notes h2 { margin-bottom: 8px; }
.notes ul { padding-left: 22px; }
.notes li { margin: 6px 0; }
.math-glue { white-space: nowrap; }
.card-math { display: block; }
footer { margin-top: 48px; padding-top: 16px; border-top: 1px solid var(--line); color: var(--muted); font-size: 13px; }
footer a { color: var(--accent); font-weight: 700; }
`;

// one card at a time: tap or Space to flip, arrows to move. See them all lists every card. the
// page works without this (every card listed, tap one to see its answer); this only adds to it
const SHARED_PAGE_SCRIPT = `
document.body.classList.add("js");
const cards = [...document.querySelectorAll(".card")];
const count = document.getElementById("count");
const back = document.getElementById("back");
const next = document.getElementById("next");
const all = document.getElementById("all");
let at = 0;
function listing() { return document.body.classList.contains("all"); }
function show() {
  cards.forEach((card, index) => { card.hidden = !listing() && index !== at; card.open = listing(); });
  count.textContent = listing() ? cards.length + (cards.length === 1 ? " card" : " cards") : (at + 1) + " of " + cards.length;
  back.disabled = at === 0;
  next.disabled = at === cards.length - 1;
}
document.getElementById("flip").addEventListener("click", () => { cards[at].open = !cards[at].open; });
back.addEventListener("click", () => { if (at > 0) { at--; show(); } });
next.addEventListener("click", () => { if (at < cards.length - 1) { at++; show(); } });
all.addEventListener("click", () => { document.body.classList.toggle("all"); all.textContent = listing() ? "One at a time" : "See them all"; show(); });
document.addEventListener("keydown", (event) => {
  if (listing() || event.metaKey || event.ctrlKey || event.altKey) return;
  if (event.key === "ArrowRight") next.click();
  else if (event.key === "ArrowLeft") back.click();
  else if (event.key === " ") { event.preventDefault(); cards[at].open = !cards[at].open; }
});
show();
`;

// a file name Finder and every phone are happy with
function shareFileName(title: string) {
  const clean = title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
  return `${clean || "Lecture"} study page.html`;
}

shareGo.addEventListener("click", async () => {
  if (!sharing) return;
  if (shareHow[1].getAttribute("aria-checked") === "true") {
    dialogNote(shareDialog, "Opening a deck in a classmate's Lecture isn't ready yet. Save the page instead, it works for anyone.");
    return;
  }
  const cards = shareCardsBox.checked ? sharing.cards : [];
  const notes = shareNotesBox.checked ? sharing.notes : null;
  if (cards.length === 0 && !notes) {
    dialogNote(shareDialog, "Pick the flashcards, the notes or both.");
    return;
  }
  shareGo.disabled = true;
  try {
    const html = sharedPage(sharing.title, sharing.where, cards, notes);
    const saved = await invoke<string | null>("save_shared_page", { name: shareFileName(sharing.title), html });
    // you closed the Save window: nothing happened
    if (!saved) return;
    shareDialog.close();
    showToast("Saved. Send it by AirDrop, Messages or email, it opens in any browser", 6000);
  } catch (error) {
    dialogNote(shareDialog, String(error));
  } finally {
    shareGo.disabled = false;
  }
});
document.querySelector("#study-share")!.addEventListener("click", openShare);

// --- Lecture Pro: what it adds and the three ways to get it. buying opens with 1.0 ---

const proDialog = document.querySelector<HTMLDialogElement>("#pro-dialog")!;
const proPlans = document.querySelector<HTMLElement>("#pro-plans")!;
const proBuy = document.querySelector<HTMLButtonElement>("#pro-buy")!;
const proKey = document.querySelector<HTMLButtonElement>("#pro-key")!;
const proCheck = document.querySelector<HTMLButtonElement>("#pro-check")!;
const proKeyForm = document.querySelector<HTMLFormElement>("#pro-key-form")!;
const proKeyInput = document.querySelector<HTMLInputElement>("#pro-key-input")!;

// Forever first, it's the one to get. the early price is over after 200 people or 60 days: take
// early out then. the shop has the last word on prices, this is what the app shows
type PlanCard = { plan: Plan; price: number; early?: number; about: string };
const PLANS: PlanCard[] = [
  { plan: "forever", price: 49, early: 39, about: "Pay once. Every Lecture update and new feature included." },
  { plan: "year", price: 34, about: "12 months of Pro" },
  { plan: "semester", price: 24, about: "5 months of Pro" },
];
const EARLY_WORDS = "Early price for the first 200 people or the first 60 days, whichever comes first.";
let pickedPlan: Plan = "forever";

function drawPlans() {
  document.querySelector("#pro-kicker")!.textContent = proStatus?.why === "beta" || modelStatus?.free_during_beta ? "Free during the beta" : planWords();
  const mine = proStatus?.why === "forever";
  proPlans.replaceChildren(
    ...(mine ? [] : PLANS).map((card) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = card.plan === "forever" ? "pro-plan best" : "pro-plan";
      button.setAttribute("role", "radio");
      button.setAttribute("aria-checked", String(card.plan === pickedPlan));
      // one stop for Tab, arrows go between them
      button.tabIndex = card.plan === pickedPlan ? 0 : -1;
      button.dataset.plan = card.plan;
      const price = makeText("span", "pro-plan-price", "");
      if (card.early) price.append(makeText("s", "", `$${card.price}`));
      price.append(`$${card.early ?? card.price}`);
      button.append(makeText("span", "pro-plan-name", PLAN_NAMES[card.plan]), price, makeText("span", "pro-plan-about", card.early ? `${card.about} ${EARLY_WORDS}` : card.about));
      button.addEventListener("click", () => pickPlan(card.plan));
      return button;
    }),
  );
  const picked = PLANS.find((card) => card.plan === pickedPlan)!;
  proBuy.hidden = mine;
  proBuy.textContent = `Get ${PLAN_NAMES[picked.plan]} for $${picked.early ?? picked.price}`;
  document.querySelector("#pro-terms")!.textContent = mine
    ? "You have Lecture Pro forever, with every Lecture update. Thank you."
    : "No subscription. You pay once, and nothing renews or charges you by itself. What Pro makes is yours to keep, even after a pass ends.";
  proKey.hidden = mine;
  proDialog.querySelector("[data-close]")!.textContent = mine ? "Done" : "Not now";
  proCheck.hidden = !proStatus?.plan;
}

function pickPlan(plan: Plan, focus = false) {
  pickedPlan = plan;
  drawPlans();
  if (focus) proPlans.querySelector<HTMLButtonElement>(`[data-plan="${plan}"]`)?.focus();
}

proPlans.addEventListener("keydown", (event) => {
  const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[event.key];
  if (!step) return;
  event.preventDefault();
  const at = PLANS.findIndex((card) => card.plan === pickedPlan);
  pickPlan(PLANS[(at + step + PLANS.length) % PLANS.length].plan, true);
});

function openPro() {
  pickedPlan = "forever";
  proKeyForm.hidden = true;
  proKeyInput.value = "";
  proDialog.querySelector(".dialog-note")?.remove();
  drawPlans();
  if (!proDialog.open) proDialog.showModal();
}

// the shop's links go here once it's open
proBuy.addEventListener("click", () =>
  dialogNote(proDialog, `Buying opens when 1.0 comes out.${modelStatus?.free_during_beta ? " Until then everything in Pro is free." : ""}`),
);

proKey.addEventListener("click", () => {
  if (!proStatus?.selling) {
    dialogNote(proDialog, "Keys start working when 1.0 comes out.");
    return;
  }
  proKeyForm.hidden = !proKeyForm.hidden;
  if (!proKeyForm.hidden) proKeyInput.focus();
});

// both wait on the store, so they can't be pressed twice
async function askStore(button: HTMLButtonElement, command: string, args = {}) {
  if (button.disabled) return false;
  button.disabled = true;
  dialogNote(proDialog, "Checking your key…");
  try {
    await invoke(command, args);
    await proChanged();
    dialogNote(proDialog, planWords());
    return true;
  } catch (error) {
    dialogNote(proDialog, String(error));
    return false;
  } finally {
    button.disabled = false;
  }
}

proKeyForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = proKeyForm.querySelector("button")!;
  if (await askStore(button, "plugin:lecture-pro|activate_pro", { key: proKeyInput.value })) {
    proKeyInput.value = "";
    proKeyForm.hidden = true;
  }
});
proCheck.addEventListener("click", () => askStore(proCheck, "plugin:lecture-pro|check_pro_key"));

// --- What's new in this version ---

const whatsNew = document.querySelector<HTMLDialogElement>("#whats-new")!;

// which list you've seen, by its data-news
const NEWS_SEEN = "newsSeen";

function newsIsSeen() {
  try {
    localStorage.setItem(NEWS_SEEN, whatsNew.dataset.news!);
  } catch {
    // nowhere to keep it, so it opens again next time
  }
}

// once after an update, never during class or over something else that's open. one that couldn't
// open waits for the next time you come back to the window
function tellNews() {
  let seen: string | null;
  try {
    seen = localStorage.getItem(NEWS_SEEN);
  } catch {
    // opening on every launch would be worse than never
    return;
  }
  if (seen === whatsNew.dataset.news || document.querySelector("dialog[open]") || !setup.hidden) return;
  if (recordButton.disabled || recordButton.classList.contains("recording") || document.hidden) return;
  openWhatsNew();
}

async function openWhatsNew() {
  newsIsSeen();
  let version = "";
  try {
    version = await getVersion();
  } catch {
    // the heading is enough without it
  }
  document.querySelector("#whats-new-version")!.textContent = version ? `Lecture ${version}` : "Lecture";
  whatsNew.showModal();
  // from the top, wherever you'd scrolled to last time
  whatsNew.querySelector(".whats-new-list")!.scrollTop = 0;
}

document.querySelector("#open-whats-new")!.addEventListener("click", openWhatsNew);
