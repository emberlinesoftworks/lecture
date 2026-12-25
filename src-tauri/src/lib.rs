pub mod cooling;
pub mod courses;
pub mod crosscheck;
pub mod dictionary;
pub mod disk;
pub mod emphasis;
pub mod importer;
pub mod lectures;
pub mod mathtext;
pub mod live;
pub mod marks;
pub mod models;
mod recorder;
pub mod shrink;
pub mod silence;
pub mod transcriber;

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use live::LiveTranscriber;
use recorder::Recording;
use serde::Serialize;
use tauri::{Emitter, Manager, State};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};
use lectures::{LectureSummary, SearchHit, Transcript};

#[derive(Default)]
struct AppState {
    recording: Mutex<Option<ActiveRecording>>,
}

// the recording plus the transcriber working through it during class
// (no transcriber if the model isn't installed yet)
struct ActiveRecording {
    recording: Recording,
    live: Option<LiveTranscriber>,
    // the file being recorded into, so it isn't mistaken for a leftover
    path: PathBuf,
}

#[derive(Serialize)]
struct StoppedRecording {
    path: String,
    marks: Vec<u64>,
    // missing if it couldn't be transcribed during class, then the window asks for it separately
    transcript: Option<Transcript>,
}

fn models_folder(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_data_dir().map_err(|e| e.to_string())?.join("models"))
}

// the speech model in use. if nothing is downloaded yet this path won't exist,
// and the window shows the first launch screen
fn model_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let folder = models_folder(app)?;
    let choice = models::current_choice(&folder, pro()).unwrap_or(models::Choice::Fast);
    Ok(folder.join(models::model_file(choice).file_name))
}

// saves the transcript next to the recording
// puts a new transcript together: the course's word fixes (if the lecture is in a course
// folder), then where the marks land
fn make_transcript(
    wav_path: &std::path::Path,
    title: Option<String>,
    mut lines: Vec<transcriber::Segment>,
    marks: &[u64],
) -> Transcript {
    courses::fix_words(&words_for(wav_path), &mut lines);
    Transcript { title, class_date: None, marks: marks::marked_ranges(&lines, marks), lines }
}

// the words to fix in a lecture: its course's own, plus the built in ones for the course's subject
fn words_for(wav_path: &std::path::Path) -> courses::Course {
    let course = lectures::course_for(wav_path).map(|folder| courses::load_course(&folder)).unwrap_or_default();
    dictionary::with_built_in(&course)
}

fn save_transcript(wav_path: &std::path::Path, transcript: &Transcript) -> Result<(), String> {
    let json = serde_json::to_string_pretty(transcript).map_err(|e| e.to_string())?;
    lectures::write_safely(&wav_path.with_extension("json"), json)
}

// where every recording, transcript and export lives
fn lecture_folder(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().document_dir().map_err(|e| e.to_string())?.join("Lecture"))
}

// only touch files in the Lecture folder, whatever path the window sends
// (lectures can be up to three folders down, like Lecture/Calculus 2/Unit 6/6.1/lecture-123.wav)
fn lecture_file(app: &tauri::AppHandle, path: &str) -> Result<PathBuf, String> {
    let folder = lecture_folder(app)?;
    let path = PathBuf::from(path);
    let sneaky = path.components().any(|part| matches!(part, std::path::Component::ParentDir));
    let depth = path.strip_prefix(&folder).map(|inside| inside.components().count()).unwrap_or(0);
    if sneaky || !(1..=lectures::MOST_FOLDERS + 1).contains(&depth) {
        return Err("That file isn't in the Lecture folder".into());
    }
    // only a lecture's own recording (lecture-<time>.wav), like Pro's check. anything else in
    // there, like a course's settings file, is never deleted, exported or written to through this
    if lectures::recorded_at(&path) == 0 || path.extension().is_none_or(|ext| ext != "wav") {
        return Err("That isn't a lecture".into());
    }
    // a link inside the folder can't lead somewhere outside it
    if let (Ok(real), Ok(real_folder)) = (path.canonicalize(), folder.canonicalize()) {
        if !real.starts_with(&real_folder) {
            return Err("That file isn't in the Lecture folder".into());
        }
    }
    Ok(path)
}

// a course or folder inside the Lecture folder, like "Calculus 2/Homework".
// none means the Lecture folder itself
fn lecture_subfolder(app: &tauri::AppHandle, place: Option<&str>) -> Result<PathBuf, String> {
    let root = lecture_folder(app)?;
    match place {
        Some(place) => Ok(root.join(lectures::check_place(place)?)),
        None => Ok(root),
    }
}

// a course's own folder (courses are always at the top)
fn course_folder(app: &tauri::AppHandle, course: &str) -> Result<PathBuf, String> {
    let folder = lecture_folder(app)?.join(lectures::check_folder_name(course)?);
    if !lectures::is_course(&folder) {
        return Err(format!("{course} isn't a course"));
    }
    Ok(folder)
}

#[tauri::command]
fn start_recording(app: tauri::AppHandle, state: State<AppState>, folder: Option<String>) -> Result<String, String> {
    let mut recording = state.recording.lock().unwrap();
    if recording.is_some() {
        return Err("Already recording".into());
    }

    // make sure the folder exists (Documents/Lecture, or a course folder in it)
    let save_in = lecture_subfolder(&app, folder.as_deref())?;
    std::fs::create_dir_all(&save_in).map_err(|e| e.to_string())?;

    // named after now, or the next second no other lecture has (Record right after Stop, or
    // an import that went a few seconds ahead). a taken name would write over that lecture
    let taken = lectures::taken_times(&lecture_folder(&app)?);
    // a clock set before 1970 gives 0 instead of a crash: the next free second still applies
    let mut timestamp = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |since| since.as_secs());
    while taken.contains(&timestamp) || save_in.join(format!("lecture-{timestamp}.wav")).exists() {
        timestamp += 1;
    }
    let path = save_in.join(format!("lecture-{timestamp}.wav"));

    // the recorder shares its audio with the transcriber as it goes
    let pending = Arc::new(Mutex::new(Vec::new()));
    let new_recording = Recording::start(path.clone(), pending.clone())?;

    let model_path = model_path(&app)?;
    let live = model_path.exists().then(|| {
        let progress_app = app.clone();
        let resting_app = app.clone();
        LiveTranscriber::start(
            model_path,
            pending,
            move |done_ms| {
                let _ = progress_app.emit("transcribed-up-to", done_ms);
            },
            move |resting| {
                let _ = resting_app.emit("transcription-resting", resting);
            },
        )
    });

    *recording = Some(ActiveRecording { recording: new_recording, live, path: path.clone() });
    // so anything heavy (like Pro's lecture naming) can stay out of the way during class
    let _ = app.emit("recording-changed", true);
    Ok(path.display().to_string())
}

#[tauri::command]
async fn stop_recording(app: tauri::AppHandle) -> Result<StoppedRecording, String> {
    finish_recording(&app).await
}

// Stop, and quitting during class. if anything goes wrong the sound is still on disk, and it's
// picked up and transcribed the next time Lecture opens (leftover_recordings)
async fn finish_recording(app: &tauri::AppHandle) -> Result<StoppedRecording, String> {
    let active = app.state::<AppState>().recording.lock().unwrap().take().ok_or("Not recording")?;

    // finishing the last minute of transcription takes a few seconds, so do it off the main thread.
    // the transcriber is always told to finish, even when the recorder failed, or it would keep going
    let finished = tauri::async_runtime::spawn_blocking(move || {
        let stopped = active.recording.stop();
        let lines = active.live.and_then(|live| live.finish().ok());
        stopped.map(|(path, marks)| (path, marks, lines))
    })
    .await;
    // only now is whisper done, so Pro's language model can't start while it's still going
    let _ = app.emit("recording-changed", false);
    let kept = "The sound is kept, and Lecture will transcribe it the next time it opens";
    let (path, marks, lines) = finished
        .map_err(|e| e.to_string())
        .and_then(|stopped| stopped)
        .map_err(|e| format!("Couldn't finish saving the recording ({e}). {kept}"))?;

    // keep the marks next to the recording so they survive restarts
    let marks_json = serde_json::to_string(&marks).map_err(|e| e.to_string())?;
    lectures::write_safely(&path.with_extension("marks.json"), marks_json)
        .map_err(|e| format!("Couldn't save the marks ({e}). {kept}"))?;

    let transcript = match lines {
        Some(lines) => {
            let transcript = make_transcript(&path, None, lines, &marks);
            save_transcript(&path, &transcript).map_err(|e| format!("Couldn't save the transcript ({e}). {kept}"))?;
            let _ = app.emit("lecture-transcribed", path.display().to_string());
            Some(transcript)
        }
        None => None,
    };

    Ok(StoppedRecording {
        path: path.display().to_string(),
        marks,
        transcript,
    })
}

// the Mark button and the hotkey both end up here
fn add_mark(app: &tauri::AppHandle) -> Result<(), String> {
    let state = app.state::<AppState>();
    let mut recording = state.recording.lock().unwrap();
    let mark_ms = recording.as_mut().ok_or("Not recording")?.recording.add_mark();

    // let the window know so it can show the mark
    app.emit("mark-added", mark_ms).map_err(|e| e.to_string())
}

// the window asks for this a few times a second to draw the level meter
#[tauri::command]
fn mic_level(state: State<AppState>) -> f32 {
    state
        .recording
        .lock()
        .unwrap()
        .as_ref()
        .map(|active| active.recording.level())
        .unwrap_or(0.0)
}

// said once when class starts, if the Mac is nearly full
#[tauri::command]
fn low_space(app: tauri::AppHandle) -> Option<String> {
    disk::low_for_class(&app.path().document_dir().ok()?)
}

// is the mic still there. the window asks about once a second while recording. when it goes
// away the Dock icon bounces until you look, since you're probably in your notes and not looking at Lecture
static MIC_LOST: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

#[tauri::command]
fn mic_state(window: tauri::WebviewWindow, state: State<AppState>) -> Option<recorder::MicState> {
    let mic = state.recording.lock().unwrap().as_ref().map(|active| active.recording.mic());
    let lost = mic.as_ref().is_some_and(|mic| mic.lost);
    if lost && !MIC_LOST.swap(lost, std::sync::atomic::Ordering::SeqCst) {
        let _ = window.request_user_attention(Some(tauri::UserAttentionType::Critical));
    }
    if !lost {
        MIC_LOST.store(false, std::sync::atomic::Ordering::SeqCst);
    }
    mic
}

#[tauri::command]
fn mark_moment(app: tauri::AppHandle) -> Result<(), String> {
    add_mark(&app)
}

// sends how far whisper has gotten to the window, for the progress in the status line
fn progress_reporter(app: &tauri::AppHandle) -> transcriber::ProgressReport {
    let app = app.clone();
    std::sync::Arc::new(move |done_ms| {
        let _ = app.emit("transcribe-progress", done_ms);
    })
}

// the Import a recording button: the mac's own Open window, for one recording or several.
// a file picker in the window only hands over the bytes, and importing needs the file itself
#[tauri::command]
async fn pick_recordings(app: tauri::AppHandle) -> Vec<String> {
    use tauri_plugin_dialog::DialogExt;
    let picked = app
        .dialog()
        .file()
        .set_title("Import a recording")
        .add_filter("Recordings", &["mp4", "mov", "m4a", "mp3", "wav", "flac"])
        .blocking_pick_files()
        .unwrap_or_default();
    picked.into_iter().filter_map(|file| file.into_path().ok()).map(|path| path.display().to_string()).collect()
}

// Share: the study page the window made (flashcards and notes in one .html file). you pick where
// it goes, then Finder shows it so it's easy to AirDrop or attach. None if you closed the window
// without saving. the biggest deck is well under this
const MOST_SHARED_PAGE_BYTES: usize = 20 * 1024 * 1024;

#[tauri::command]
async fn save_shared_page(app: tauri::AppHandle, name: String, html: String) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    if html.len() > MOST_SHARED_PAGE_BYTES {
        return Err("That's too much to put on one page".into());
    }
    // only a plain file name, the save window picks the folder
    let name: String = name.chars().filter(|c| !matches!(c, '/' | '\\' | ':') && !c.is_control()).collect();
    let name = if name.trim().is_empty() { "Lecture study page.html".to_string() } else { name };
    let picked = app
        .dialog()
        .file()
        .set_title("Save the study page")
        .set_file_name(&name)
        .add_filter("Web page", &["html"])
        .blocking_save_file();
    let Some(path) = picked.and_then(|file| file.into_path().ok()) else { return Ok(None) };
    let path = if path.extension().is_some_and(|ext| ext == "html") { path } else { path.with_extension("html") };
    lectures::write_safely(&path, html.as_bytes())?;
    let _ = tauri_plugin_opener::reveal_item_in_dir(&path);
    Ok(Some(path.display().to_string()))
}

// a video or audio file you dropped on the window becomes a lecture in the Save to folder.
// it isn't transcribed here, the window does that next with the usual progress bar
#[tauri::command]
async fn import_media(app: tauri::AppHandle, state: State<'_, AppState>, source: String, folder: Option<String>) -> Result<ImportedLecture, String> {
    if state.recording.lock().unwrap().is_some() {
        return Err("Stop recording before adding a video".into());
    }
    let source = PathBuf::from(source);
    if !source.is_file() {
        return Err("That isn't a file Lecture can open".into());
    }
    let destination = lecture_subfolder(&app, folder.as_deref())?;
    std::fs::create_dir_all(&destination).map_err(|e| e.to_string())?;
    // every lecture's time, everywhere, since the time is the file name
    // the times in the file names, not the class dates shown (a class date can match another file's time)
    let taken = lectures::list_lectures(&lecture_folder(&app)?)
        .iter()
        .map(|lecture| lectures::recorded_at(std::path::Path::new(&lecture.path)))
        .collect();
    let title = source.file_stem().map(|stem| stem.to_string_lossy().into_owned()).unwrap_or_default();

    let (path, length_ms) = tauri::async_runtime::spawn_blocking(move || importer::import_into(&source, &destination, &taken))
        .await
        .map_err(|e| e.to_string())??;
    Ok(ImportedLecture { path: path.display().to_string(), title, length_ms })
}

// a lecture you already have from the same file, so the window can ask before importing it twice
#[tauri::command]
fn already_imported(app: tauri::AppHandle, source: String) -> Result<Option<lectures::LectureSummary>, String> {
    let lectures = lectures::list_lectures(&lecture_folder(&app)?);
    Ok(importer::already_have(&lectures, std::path::Path::new(&source)).cloned())
}

#[derive(serde::Serialize)]
struct ImportedLecture {
    path: String,
    // the file's name, used as the lecture's name
    title: String,
    // for the progress bar while it's transcribed
    length_ms: i64,
}

// Cancel while a file is transcribing. whisper checks it as it goes and gives up
static STOP_FILE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
// what a cancelled transcription returns, so the window can tell it from a real error
const CANCELLED: &str = "Cancelled";

#[tauri::command]
fn cancel_transcribing() {
    STOP_FILE.store(true, std::sync::atomic::Ordering::SeqCst);
}

// full speed is a setting on the Speech model screen: no breaks, and the Mac gets warm.
// kept here too so switching it while a file is transcribing counts right away (Dec 5)
static FULL_SPEED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

// a whole recording at once (an import, Transcribe again), at a pace that keeps the mac cool
// whisper is working on a file (an import, Transcribe again, or one recovered from last time).
// quitting waits until it's let go of the speech model (see quit_carefully)
static TRANSCRIBING_FILE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

// clears TRANSCRIBING_FILE however transcribe_file ends: done, cancelled or failed
struct FileTranscribing;
impl Drop for FileTranscribing {
    fn drop(&mut self) {
        TRANSCRIBING_FILE.store(false, std::sync::atomic::Ordering::SeqCst);
    }
}

const BUSY_TRANSCRIBING: &str = "Another recording is being transcribed. Wait for it to finish, then try again.";

// one file at a time. the window only ever starts one, but if two ever overlapped they'd both
// run whisper on the GPU and share STOP_FILE (a Cancel would stop both, and the first to end
// would say nothing's transcribing while the other still was). so the second is turned away
// here, before it says it's started
fn start_transcribing_file() -> Result<FileTranscribing, String> {
    use std::sync::atomic::Ordering::SeqCst;
    if QUITTING.load(SeqCst) {
        return Err("Lecture is quitting. It picks this up again next time it opens.".into());
    }
    TRANSCRIBING_FILE.compare_exchange(false, true, SeqCst, SeqCst).map(|_| FileTranscribing).map_err(|_| BUSY_TRANSCRIBING.to_string())
}

// claimed: from start_transcribing_file, let go when this ends
fn transcribe_file(
    app: &tauri::AppHandle,
    model_path: &std::path::Path,
    wav_path: &std::path::Path,
    claimed: FileTranscribing,
) -> Result<Vec<transcriber::Segment>, String> {
    use std::sync::atomic::Ordering::SeqCst;
    let _done = claimed;
    // a Cancel from an earlier one doesn't count for this one, unless the app is quitting
    if !QUITTING.load(SeqCst) {
        STOP_FILE.store(false, SeqCst);
    }
    FULL_SPEED.store(models_folder(app).is_ok_and(|folder| models::full_speed(&folder)), SeqCst);
    let report = progress_reporter(app);
    let resting_app = app.clone();
    let pacer = cooling::Pacer::new();
    // low priority like during class unless it's at full speed. the priority is this thread's,
    // and it's set again partway if full speed was switched
    let fast = std::sync::atomic::AtomicBool::new(FULL_SPEED.load(SeqCst));
    if fast.load(SeqCst) {
        cooling::hurry_up();
    } else {
        cooling::run_in_background();
    }
    let breathe: transcriber::Breather = Box::new(move || {
        let full_speed = FULL_SPEED.load(SeqCst);
        if fast.swap(full_speed, SeqCst) != full_speed {
            if full_speed {
                cooling::hurry_up();
            } else {
                cooling::run_in_background();
            }
        }
        // at full speed it skips every break, and takes the message away if there was one
        pacer.breathe(&|| STOP_FILE.load(SeqCst) || FULL_SPEED.load(SeqCst), &|resting| {
            let _ = resting_app.emit("file-resting", resting);
        });
    });
    let lines = transcriber::transcribe(model_path, wav_path, report, breathe, &STOP_FILE);
    // back to normal, since this thread gets reused
    cooling::hurry_up();
    if STOP_FILE.swap(false, std::sync::atomic::Ordering::SeqCst) {
        return Err(CANCELLED.into());
    }
    lines
}

#[tauri::command]
async fn transcribe(app: tauri::AppHandle, path: String, marks: Vec<u64>) -> Result<Transcript, String> {
    let model_path = model_path(&app)?;
    if !model_path.exists() {
        return Err(format!("Model not found at {}", model_path.display()));
    }

    // whisper takes a while, so run it off the main thread to keep the window responsive
    let wav_path = lecture_file(&app, &path)?;
    let claimed = start_transcribing_file()?;
    let progress_app = app.clone();
    // like recording-changed, so anything heavy can wait until this is done
    let _ = app.emit("file-transcribing", true);
    let lines = tauri::async_runtime::spawn_blocking(move || {
        transcribe_file(&progress_app, &model_path, &wav_path, claimed)
    })
    .await;
    let _ = app.emit("file-transcribing", false);
    let lines = lines.map_err(|e| e.to_string())??;

    let transcript = make_transcript(&lecture_file(&app, &path)?, None, lines, &marks);

    save_transcript(&lecture_file(&app, &path)?, &transcript)?;
    let _ = app.emit("lecture-transcribed", &path);
    Ok(transcript)
}

// runs a saved lecture through the current model again (after a fix to transcription,
// or after switching to the more accurate model). the old transcript is kept
// next to it as .before.json in case the new one is worse
#[tauri::command]
async fn retranscribe(app: tauri::AppHandle, path: String) -> Result<Transcript, String> {
    let model_path = model_path(&app)?;
    if !model_path.exists() {
        return Err("Download a speech model first".into());
    }

    let wav_path = lecture_file(&app, &path)?;

    // nothing on disk changes until whisper is done, so Cancel (or an error) leaves the
    // lecture exactly how it was, its old .before.json included
    let audio_path = wav_path.clone();
    let claimed = start_transcribing_file()?;
    let progress_app = app.clone();
    let _ = app.emit("file-transcribing", true);
    let lines = tauri::async_runtime::spawn_blocking(move || {
        transcribe_file(&progress_app, &model_path, &audio_path, claimed)
    })
    .await;
    let _ = app.emit("file-transcribing", false);
    let lines = lines.map_err(|e| e.to_string())??;

    // that took minutes. it could have been moved, renamed or given another date meanwhile, so
    // all of that is looked up now and not before
    let _files = files_lock();
    let wav_path = lectures::where_is(&lecture_folder(&app)?, &wav_path).ok_or("This lecture isn't there anymore")?;
    let marks: Vec<u64> = std::fs::read_to_string(wav_path.with_extension("marks.json"))
        .ok()
        .and_then(|json| serde_json::from_str(&json).ok())
        .unwrap_or_default();
    // keep the name you gave it, and the class date you set
    let old = lectures::load_transcript(&wav_path).ok();
    let title = old.as_ref().and_then(|old| old.title.clone());
    let class_date = old.and_then(|old| old.class_date);

    let mut transcript = make_transcript(&wav_path, title, lines, &marks);
    transcript.class_date = class_date;
    let transcript_path = wav_path.with_extension("json");
    if transcript_path.exists() {
        std::fs::copy(&transcript_path, wav_path.with_extension("before.json")).map_err(|e| e.to_string())?;
    }
    save_transcript(&wav_path, &transcript)?;
    let _ = app.emit("lecture-transcribed", wav_path.display().to_string());
    Ok(transcript)
}

// --- slides ---

// where the lecture's slides are, if it has any. the window loads them through the asset protocol
#[tauri::command]
fn lecture_slides(app: tauri::AppHandle, path: String) -> Result<Option<String>, String> {
    let slides = lectures::slides_file(&lecture_file(&app, &path)?);
    Ok(slides.exists().then(|| slides.display().to_string()))
}

// a PDF dropped on the window: copied in, the original is left where it was
#[tauri::command]
fn attach_slides(app: tauri::AppHandle, path: String, source: String) -> Result<String, String> {
    let wav_path = lecture_file(&app, &path)?;
    let pdf = std::fs::read(&source).map_err(|_| "Couldn't read that file".to_string())?;
    Ok(lectures::save_slides(&wav_path, &pdf)?.display().to_string())
}

// slides already on other lectures nearby, to use for this one too (one set of notes often covers
// a few videos, like 6.1 part 1 and part 2). the same folder first, then the rest of the course,
// newest first
#[derive(serde::Serialize)]
struct SlidesNearby {
    // the lecture they're on
    path: String,
    title: Option<String>,
    recorded_at: u64,
    // the PDF itself, to copy
    slides: String,
    // other lectures with the very same PDF, shown as one choice with this one
    also: Vec<SharedSlides>,
}

#[derive(serde::Serialize)]
struct SharedSlides {
    path: String,
    title: Option<String>,
    recorded_at: u64,
}

// off the window's thread, since it may have to read a few PDFs
#[tauri::command(async)]
fn slides_nearby(app: tauri::AppHandle, path: String) -> Result<Vec<SlidesNearby>, String> {
    let wav_path = lecture_file(&app, &path)?;
    let folder = wav_path.parent().map(std::path::Path::to_path_buf);
    let course = lectures::course_for(&wav_path);
    let mut nearby: Vec<(bool, SlidesNearby)> = lectures::list_lectures(&lecture_folder(&app)?)
        .into_iter()
        .filter(|lecture| lecture.path != wav_path.display().to_string())
        .filter_map(|lecture| {
            let other = std::path::PathBuf::from(&lecture.path);
            let same_folder = other.parent().map(std::path::Path::to_path_buf) == folder;
            let same_course = course.is_some() && lectures::course_for(&other) == course;
            let slides = lectures::slides_file(&other);
            if !(same_folder || same_course) || !slides.exists() {
                return None;
            }
            Some((same_folder, SlidesNearby { path: lecture.path, title: lecture.title, recorded_at: lecture.recorded_at, slides: slides.display().to_string(), also: Vec::new() }))
        })
        .collect();
    nearby.sort_by(|a, b| b.0.cmp(&a.0).then(b.1.recorded_at.cmp(&a.1.recorded_at)));
    // a section's videos usually all got the same notes, so the same PDF is one choice, not three
    let mut choices: Vec<SlidesNearby> = Vec::new();
    for (_, lecture) in nearby {
        match choices.iter_mut().find(|first| lectures::same_file(&first.slides, &lecture.slides)) {
            Some(first) => first.also.push(SharedSlides { path: lecture.path, title: lecture.title, recorded_at: lecture.recorded_at }),
            None => choices.push(lecture),
        }
    }
    choices.truncate(4);
    Ok(choices)
}

// a PDF picked with Add slides: the window only has its bytes, so they come as the raw body,
// with the lecture in a header (a JSON array of every byte would be huge)
#[tauri::command]
fn attach_slides_data(app: tauri::AppHandle, request: tauri::ipc::Request<'_>) -> Result<String, String> {
    let tauri::ipc::InvokeBody::Raw(pdf) = request.body() else {
        return Err("The slides didn't come through".into());
    };
    let path = request
        .headers()
        .get("lecture")
        .and_then(|value| value.to_str().ok())
        .map(|value| urlencoding_decode(value))
        .ok_or("Which lecture are these slides for?")?;
    let wav_path = lecture_file(&app, &path)?;
    Ok(lectures::save_slides(&wav_path, pdf)?.display().to_string())
}

#[tauri::command]
fn remove_slides(app: tauri::AppHandle, path: String) -> Result<(), String> {
    lectures::remove_slides(&lecture_file(&app, &path)?)
}

// the header is encodeURIComponent'd, so a path with spaces or accents survives
fn urlencoding_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Some(byte) = text.get(i + 1..i + 3).and_then(|hex| u8::from_str_radix(hex, 16).ok()) {
                out.push(byte);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[tauri::command]
fn delete_lecture(app: tauri::AppHandle, path: String) -> Result<(), String> {
    let _files = files_lock();
    lectures::delete_lecture(&lecture_file(&app, &path)?)?;
    // anything else kept about it (Pro's notes and flashcards) can go too
    let _ = app.emit("lecture-deleted", path);
    Ok(())
}

#[tauri::command]
fn rename_lecture(app: tauri::AppHandle, path: String, title: String) -> Result<(), String> {
    lectures::rename_lecture(&lecture_file(&app, &path)?, &title)
}

// folder: none moves it back out to the main list. returns where it ended up
#[tauri::command]
fn move_lecture(app: tauri::AppHandle, path: String, folder: Option<String>) -> Result<String, String> {
    let to_folder = lecture_subfolder(&app, folder.as_deref())?;
    let _files = files_lock();
    let new_path = lectures::move_lecture(&lecture_file(&app, &path)?, &to_folder)?;
    Ok(new_path.display().to_string())
}

// the subject and word list for a course folder
#[tauri::command]
fn course_settings(app: tauri::AppHandle, folder: String) -> Result<courses::Course, String> {
    Ok(courses::load_course(&course_folder(&app, &folder)?))
}

// saves it, then fixes the words in the lectures already in the folder. returns how many changed
#[tauri::command]
fn save_course(app: tauri::AppHandle, folder: String, course: courses::Course) -> Result<usize, String> {
    let folder = course_folder(&app, &folder)?;
    courses::save_course(&folder, &course)?;
    lectures::fix_words_in_folder(&folder, &dictionary::with_built_in(&courses::load_course(&folder)))
}

// folder: none is the main list. files: the recordings' file names, top to bottom
#[tauri::command]
fn save_order(app: tauri::AppHandle, folder: Option<String>, files: Vec<String>) -> Result<(), String> {
    if let Some(place) = &folder {
        lectures::check_place(place)?;
    }
    lectures::save_order(&lecture_folder(&app)?, folder.as_deref(), files)
}

#[tauri::command]
async fn list_places(app: tauri::AppHandle) -> Result<Vec<lectures::Place>, String> {
    Ok(lectures::list_places(&lecture_folder(&app)?))
}

// a new course (always at the top) or folder (at the top, or inside a course or folder)
// drags a folder into a course or a top level folder, or back out to the top (into: none)
#[tauri::command]
fn move_place(app: tauri::AppHandle, path: String, into: Option<String>) -> Result<String, String> {
    let _files = files_lock();
    lectures::move_place(&lecture_folder(&app)?, &path, into.as_deref())
}

#[tauri::command]
fn create_place(app: tauri::AppHandle, name: String, parent: Option<String>, course: bool) -> Result<String, String> {
    let root = lecture_folder(&app)?;
    std::fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    lectures::create_place(&root, parent.as_deref(), &name, course)
}

// turns a top level folder into a course (gives it a subject and word fixes)
#[tauri::command]
fn make_course(app: tauri::AppHandle, folder: String) -> Result<(), String> {
    let path = lecture_folder(&app)?.join(lectures::check_folder_name(&folder)?);
    if !path.is_dir() {
        return Err(format!("{folder} isn't there anymore"));
    }
    if !lectures::is_course(&path) {
        courses::save_course(&path, &courses::Course::default())?;
    }
    Ok(())
}

// turns a course back into a plain folder. its lectures stay put, the word fixes
// already made to them stay too (the originals are still in .original.json)
#[tauri::command]
fn make_folder(app: tauri::AppHandle, folder: String) -> Result<(), String> {
    let path = course_folder(&app, &folder)?;
    std::fs::remove_file(path.join(".course.json")).map_err(|e| e.to_string())
}

#[tauri::command]
fn rename_place(app: tauri::AppHandle, path: String, new_name: String) -> Result<String, String> {
    let _files = files_lock();
    lectures::rename_place(&lecture_folder(&app)?, &path, &new_name)
}

#[tauri::command]
fn delete_place(app: tauri::AppHandle, path: String) -> Result<(), String> {
    let _files = files_lock();
    lectures::delete_place(&lecture_folder(&app)?, &path)
}

// what fixing a word from the transcript did
#[derive(serde::Serialize)]
struct FixedWord {
    transcript: Transcript,
    // the course it went into (none when the lecture isn't in one, then only this lecture is fixed)
    course: Option<String>,
    // how many lectures changed
    lectures: usize,
}

// double clicking a word in the transcript: fix it here, and in every lecture of the course if there is one
#[tauri::command]
fn fix_word(app: tauri::AppHandle, path: String, heard: String, word: String) -> Result<FixedWord, String> {
    let wav_path = lecture_file(&app, &path)?;
    let mut one_word = courses::Course::default();
    courses::add_word(&mut one_word, &word, &heard)?;

    // you're asking for it now, so a time you changed it back in this lecture doesn't count anymore
    let mut transcript = lectures::load_transcript(&wav_path)?;
    let heard_lower = heard.trim().to_lowercase();
    for line in transcript.lines.iter_mut() {
        line.kept.retain(|kept| *kept != heard_lower);
    }
    save_transcript(&wav_path, &transcript)?;

    let Some(course_folder) = lectures::course_for(&wav_path) else {
        let (transcript, changed) = lectures::fix_lecture(&wav_path, transcript, &one_word)?;
        return Ok(FixedWord { transcript, course: None, lectures: changed as usize });
    };

    let mut course = courses::load_course(&course_folder);
    courses::add_word(&mut course, &word, &heard)?;
    courses::save_course(&course_folder, &course)?;
    let lectures = lectures::fix_words_in_folder(&course_folder, &dictionary::with_built_in(&courses::load_course(&course_folder)))?;
    Ok(FixedWord {
        transcript: lectures::load_transcript(&wav_path)?,
        course: course_folder.file_name().map(|name| name.to_string_lossy().into_owned()),
        lectures,
    })
}

// a word a course fix changed: put back what was heard (and leave it that way in this line)
#[tauri::command]
fn change_back_fix(app: tauri::AppHandle, path: String, line: usize, fix: usize) -> Result<Transcript, String> {
    let wav_path = lecture_file(&app, &path)?;
    let mut transcript = lectures::load_transcript(&wav_path)?;
    let segment = transcript.lines.get_mut(line).ok_or("That line isn't there anymore")?;
    courses::change_back(segment, fix)?;
    save_transcript(&wav_path, &transcript)?;
    Ok(transcript)
}

// the second opinion on unsure words, run after a transcript is ready.
// uses whichever model you aren't using, if it's downloaded
#[tauri::command]
async fn cross_check(app: tauri::AppHandle, state: State<'_, AppState>, path: String) -> Result<Transcript, String> {
    let wav_path = lecture_file(&app, &path)?;
    let transcript = lectures::load_transcript(&wav_path)?;
    // part of Pro. and not during class, one model running is plenty
    if !pro() || state.recording.lock().unwrap().is_some() {
        return Ok(transcript);
    }
    let folder = models_folder(&app)?;
    let other = match models::current_choice(&folder, pro()) {
        Some(models::Choice::Fast) => models::Choice::Accurate,
        _ => models::Choice::Fast,
    };
    let other_model = folder.join(models::model_file(other).file_name);
    if !other_model.exists() || transcript.lines.iter().all(|line| line.unsure.is_empty()) {
        return Ok(transcript);
    }

    let lines = transcript.lines.clone();
    let audio_path = wav_path.clone();
    let results = tauri::async_runtime::spawn_blocking(move || crosscheck::second_opinion(&other_model, &audio_path, &lines))
        .await
        .map_err(|e| e.to_string())??;

    // you might have fixed words while it was listening, so only lines that haven't changed get updated
    let mut latest = lectures::load_transcript(&wav_path)?;
    for ((now, before), result) in latest.lines.iter_mut().zip(&transcript.lines).zip(results) {
        if let Some(unsure) = result {
            if now.text == before.text {
                now.unsure = unsure;
            }
        }
    }
    save_transcript(&wav_path, &latest)?;
    Ok(latest)
}

// that word is right after all, so it doesn't need the gray underline
#[tauri::command]
fn sure_now(app: tauri::AppHandle, path: String, line: usize, word: usize) -> Result<Transcript, String> {
    let wav_path = lecture_file(&app, &path)?;
    let mut transcript = lectures::load_transcript(&wav_path)?;
    let segment = transcript.lines.get_mut(line).ok_or("That line isn't there anymore")?;
    if word < segment.unsure.len() {
        segment.unsure.remove(word);
    }
    save_transcript(&wav_path, &transcript)?;
    Ok(transcript)
}

// everything the professor said about the exam in one lecture, sorted the same way the course page does
#[tauri::command]
fn exam_notes(app: tauri::AppHandle, path: String, minutes_behind_utc: i64) -> Result<Vec<emphasis::SortedNote>, String> {
    let wav_path = lecture_file(&app, &path)?;
    let transcript = lectures::load_transcript(&wav_path)?;
    let course = lectures::course_for(&wav_path).map(|folder| courses::load_course(&folder)).unwrap_or_default();
    let file = wav_path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
    let day = emphasis::day_of(lectures::class_time(&wav_path, &transcript), minutes_behind_utc);
    Ok(emphasis::sorted_notes(&transcript.lines, &file, &day, &course))
}

// you put an exam note somewhere yourself: moved it, said it isn't about an exam,
// added a line Lecture missed, or put it back to automatic (clear)
#[tauri::command]
fn choose_exam(app: tauri::AppHandle, path: String, at_ms: i64, exam: Option<String>, added: bool, clear: bool) -> Result<(), String> {
    let wav_path = lecture_file(&app, &path)?;
    let folder = lectures::course_for(&wav_path).ok_or("This lecture isn't in a course")?;
    let mut course = courses::load_course(&folder);
    let file = wav_path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
    emphasis::choose(&mut course, &file, at_ms, exam, added, clear);
    courses::save_course(&folder, &course)
}

// renaming an exam on the course page keeps the notes you put under it
#[tauri::command]
fn rename_exam(app: tauri::AppHandle, folder: String, old: String, name: String, date: String) -> Result<(), String> {
    let folder = course_folder(&app, &folder)?;
    let mut course = courses::load_course(&folder);
    emphasis::rename_exam(&mut course, &old, &name);
    for exam in &mut course.exams {
        if exam.name == old {
            exam.name = name.clone();
            exam.date = date.clone();
        }
    }
    courses::save_course(&folder, &course)
}

// the course page's exam list: what was said about each exam, across every lecture in the course.
// today and minutes_behind_utc come from the window so dates are in your time zone
// async ones like this run off the window's own thread, so reading a big library never freezes it
#[tauri::command]
async fn course_exam_notes(
    app: tauri::AppHandle,
    folder: String,
    today: String,
    minutes_behind_utc: i64,
) -> Result<Vec<emphasis::ExamGroup>, String> {
    let folder = course_folder(&app, &folder)?;
    let course = courses::load_course(&folder);
    Ok(emphasis::course_notes(&folder, &course, &today, minutes_behind_utc))
}

// each line with its math written out, for lectures in a math course (none for anything else)
#[tauri::command]
fn math_view(app: tauri::AppHandle, path: String) -> Result<Option<Vec<String>>, String> {
    let wav_path = lecture_file(&app, &path)?;
    if !lectures::is_math(&wav_path) {
        return Ok(None);
    }
    let transcript = lectures::load_transcript(&wav_path)?;
    Ok(Some(transcript.lines.iter().map(|line| mathtext::to_math(&line.text)).collect()))
}

// hides lines (a side conversation, a name) or brings them back
#[tauri::command]
fn hide_lines(app: tauri::AppHandle, path: String, first: usize, last: usize, hidden: bool) -> Result<Transcript, String> {
    lectures::set_hidden(&lecture_file(&app, &path)?, first, last, hidden)
}

// "Not about the exam" on a line, and taking it back
#[tauri::command]
fn set_not_exam(app: tauri::AppHandle, path: String, line: usize, not_exam: bool) -> Result<Transcript, String> {
    lectures::set_not_exam(&lecture_file(&app, &path)?, line, not_exam)
}

// every fix that became this word was right
#[tauri::command]
fn keep_all_fixes(app: tauri::AppHandle, path: String, word: String) -> Result<Transcript, String> {
    let wav_path = lecture_file(&app, &path)?;
    let mut transcript = lectures::load_transcript(&wav_path)?;
    courses::keep_all(&mut transcript.lines, &word);
    save_transcript(&wav_path, &transcript)?;
    Ok(transcript)
}

// changes just the spot you double clicked, nothing else
#[tauri::command]
fn change_one_word(
    app: tauri::AppHandle,
    path: String,
    line: usize,
    near: usize,
    heard: String,
    word: String,
) -> Result<Transcript, String> {
    let wav_path = lecture_file(&app, &path)?;
    let mut transcript = lectures::load_transcript(&wav_path)?;
    let segment = transcript.lines.get_mut(line).ok_or("That line isn't there anymore")?;
    courses::change_one(segment, near, &heard, &word)?;
    save_transcript(&wav_path, &transcript)?;
    Ok(transcript)
}

// the fix was right, stop underlining it
#[tauri::command]
fn keep_fix(app: tauri::AppHandle, path: String, line: usize, fix: usize) -> Result<Transcript, String> {
    let wav_path = lecture_file(&app, &path)?;
    let mut transcript = lectures::load_transcript(&wav_path)?;
    let segment = transcript.lines.get_mut(line).ok_or("That line isn't there anymore")?;
    courses::keep_fix(segment, fix)?;
    save_transcript(&wav_path, &transcript)?;
    Ok(transcript)
}

// when the class actually was, for a lecture added after the fact. none goes back to the
// time it was recorded or added. the file keeps its name: notes and flashcards go by it
#[tauri::command]
fn set_class_date(app: tauri::AppHandle, path: String, at: Option<u64>) -> Result<(), String> {
    let wav_path = lecture_file(&app, &path)?;
    let mut transcript = lectures::load_transcript(&wav_path)?;
    transcript.class_date = at;
    save_transcript(&wav_path, &transcript)
}

// recordings from a class the app quit or crashed during, fixed up and ready to transcribe
#[derive(serde::Serialize)]
struct Leftover {
    path: String,
    length_ms: i64,
}

#[tauri::command]
fn leftover_recordings(app: tauri::AppHandle, state: State<AppState>) -> Result<Vec<Leftover>, String> {
    let recording_now = state.recording.lock().unwrap().as_ref().map(|active| active.path.clone());
    Ok(lectures::leftover_recordings(&lecture_folder(&app)?, recording_now.as_deref())
        .into_iter()
        .map(|(path, length_ms)| Leftover { path: path.display().to_string(), length_ms })
        .collect())
}

// quitting takes care. whisper's GPU code checks, as the app exits, that nothing still holds
// the GPU, and stops the app hard if something does: a ⌘Q mid-class (or mid-import) showed
// "quit unexpectedly" (Dec 6). so the speech model is always let go of first, and during class
// you're asked, since a stray ⌘Q shouldn't end it
static ASKING_TO_QUIT: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
static QUITTING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

fn quit_carefully(app: &tauri::AppHandle) {
    use std::sync::atomic::Ordering::SeqCst;
    // already on its way out (saving, or waiting on whisper): another ⌘Q would only cut that short
    if QUITTING.load(SeqCst) {
        return;
    }
    if recording(app) {
        // shown a moment later, not in the middle of the menu or window event
        let later = app.clone();
        let _ = app.run_on_main_thread(move || ask_before_quitting(&later));
        return;
    }
    QUITTING.store(true, SeqCst);
    // a file being transcribed is cancelled. it's picked up again the next time Lecture opens
    STOP_FILE.store(true, SeqCst);
    let app = app.clone();
    std::thread::spawn(move || {
        // whisper checks for Cancel often, so this is quick. after 30 seconds it quits anyway
        for _ in 0..300 {
            if !TRANSCRIBING_FILE.load(SeqCst) {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        app.exit(0);
    });
}

fn ask_before_quitting(app: &tauri::AppHandle) {
    use std::sync::atomic::Ordering::SeqCst;
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
    // one question at a time, however many times you press ⌘Q
    if ASKING_TO_QUIT.swap(true, SeqCst) {
        return;
    }
    let app = app.clone();
    app.dialog()
        .message("You're recording. Stop and save the lecture, then quit?")
        .title("Lecture is recording")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom("Stop and quit".into(), "Keep recording".into()))
        .show(move |stop| {
            ASKING_TO_QUIT.store(false, SeqCst);
            if !stop {
                return;
            }
            QUITTING.store(true, SeqCst);
            tauri::async_runtime::spawn(async move {
                // the live transcriber finishes and lets go of whisper here. even if saving
                // fails, the sound is on disk and comes back next time
                if let Err(error) = finish_recording(&app).await {
                    eprintln!("stopping before quitting: {error}");
                }
                app.exit(0);
            });
        });
}

// ⌘Q goes through Lecture, not straight to macOS: the standard Quit item ends the app before
// anything can say "wait, you're recording"
#[cfg(target_os = "macos")]
fn use_our_quit(app: &tauri::AppHandle) -> tauri::Result<()> {
    use tauri::menu::{Menu, MenuItem, MenuItemKind};
    let menu = Menu::default(app)?;
    if let Some(MenuItemKind::Submenu(app_menu)) = menu.items()?.into_iter().next() {
        for item in app_menu.items()? {
            if let MenuItemKind::Predefined(standard) = &item {
                let text = standard.text()?;
                if text.starts_with("Quit") {
                    app_menu.remove(standard)?;
                    app_menu.append(&MenuItem::with_id(app, "quit", text, true, Some("CmdOrCtrl+Q"))?)?;
                }
            }
        }
    }
    app.set_menu(menu)?;
    Ok(())
}

fn recording(app: &tauri::AppHandle) -> bool {
    app.state::<AppState>().recording.lock().unwrap().is_some()
}

fn busy_with_whisper(app: &tauri::AppHandle) -> bool {
    recording(app) || TRANSCRIBING_FILE.load(std::sync::atomic::Ordering::SeqCst)
}

#[tauri::command]
async fn list_lectures(app: tauri::AppHandle) -> Result<Vec<LectureSummary>, String> {
    Ok(lectures::list_lectures(&lecture_folder(&app)?))
}

#[tauri::command]
fn open_lecture(app: tauri::AppHandle, path: String) -> Result<Transcript, String> {
    let wav_path = lecture_file(&app, &path)?;
    let transcript = lectures::load_transcript(&wav_path)?;
    // the built in words can grow with updates, so older lectures catch up when they're opened
    match lectures::fix_lecture(&wav_path, transcript.clone(), &words_for(&wav_path)) {
        Ok((fixed, _)) => Ok(fixed),
        Err(_) => Ok(transcript),
    }
}

#[tauri::command]
async fn search_lectures(app: tauri::AppHandle, query: String) -> Result<Vec<SearchHit>, String> {
    Ok(lectures::search(&lecture_folder(&app)?, &query))
}

// saves a Markdown copy next to the recording and shows it in Finder
#[tauri::command]
fn export_lecture(app: tauri::AppHandle, path: String, title: String, math: bool) -> Result<String, String> {
    let markdown_path = lectures::export_markdown(&lecture_file(&app, &path)?, &title, math)?;
    tauri_plugin_opener::reveal_item_in_dir(&markdown_path).map_err(|e| e.to_string())?;
    Ok(markdown_path.display().to_string())
}

// --- Smaller recordings (Settings): classes older than two weeks kept as AAC (shrink.rs) ---

static SMALLER_RECORDINGS: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
// look now instead of at the next check (it was just turned on)
static CHECK_SMALLER_NOW: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
// held while lectures' files are moved, deleted, or swapped for their smaller copy, so a class
// can't be made smaller halfway through a move
static LECTURE_FILES: Mutex<()> = Mutex::new(());
// the lecture open in the window. it could be playing, so it's left as it is
static OPEN_SOUND: Mutex<Option<PathBuf>> = Mutex::new(None);

fn files_lock() -> std::sync::MutexGuard<'static, ()> {
    LECTURE_FILES.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn open_sound() -> Option<PathBuf> {
    OPEN_SOUND.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clone()
}

fn seconds_now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |since| since.as_secs())
}

// the file a lecture's sound is in (the .m4a for a class kept smaller). the window asks when it
// opens a lecture, which is also how the app knows which one is open
#[tauri::command]
fn sound_file(app: tauri::AppHandle, path: String) -> Result<String, String> {
    let wav_path = lecture_file(&app, &path)?;
    *OPEN_SOUND.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(wav_path.clone());
    Ok(shrink::sound_file(&wav_path).display().to_string())
}

#[tauri::command]
fn set_smaller_recordings(app: tauri::AppHandle, on: bool) -> Result<(), String> {
    if on && !cfg!(target_os = "macos") {
        return Err("Smaller recordings only work on a Mac for now".into());
    }
    models::save_smaller_recordings(&models_folder(&app)?, on)?;
    SMALLER_RECORDINGS.store(on, std::sync::atomic::Ordering::SeqCst);
    if on {
        CHECK_SMALLER_NOW.store(true, std::sync::atomic::Ordering::SeqCst);
    }
    Ok(())
}

#[tauri::command]
fn smaller_recordings_status(app: tauri::AppHandle) -> Result<shrink::Status, String> {
    let on = SMALLER_RECORDINGS.load(std::sync::atomic::Ordering::SeqCst);
    Ok(shrink::status(&lecture_folder(&app)?, on, seconds_now(), open_sound().as_deref()))
}

// class, a file transcribing, or quitting: making classes smaller waits
fn too_busy_to_shrink(app: &tauri::AppHandle) -> bool {
    use std::sync::atomic::Ordering::SeqCst;
    let recording = app.state::<AppState>().recording.lock().map(|recording| recording.is_some()).unwrap_or(true);
    recording || TRANSCRIBING_FILE.load(SeqCst) || QUITTING.load(SeqCst)
}

// runs the whole time the app is open: a minute and a half after launch, then every 20 minutes
// (or right away when it's turned on), it makes the classes older than two weeks smaller, one at
// a time, while your Mac is free. one that doesn't work out is left full size and not tried
// again until the next launch
fn keep_recordings_small(app: tauri::AppHandle) {
    use std::sync::atomic::Ordering::SeqCst;
    use std::time::{Duration, Instant};
    SMALLER_RECORDINGS.store(models_folder(&app).is_ok_and(|folder| models::smaller_recordings(&folder)), SeqCst);
    let mut next_look = Instant::now() + Duration::from_secs(90);
    let mut gave_up: std::collections::HashSet<PathBuf> = std::collections::HashSet::new();
    loop {
        std::thread::sleep(Duration::from_secs(5));
        if QUITTING.load(SeqCst) {
            return;
        }
        let asked = CHECK_SMALLER_NOW.swap(false, SeqCst);
        if !asked && Instant::now() < next_look {
            continue;
        }
        next_look = Instant::now() + Duration::from_secs(20 * 60);
        if !SMALLER_RECORDINGS.load(SeqCst) {
            continue;
        }
        if too_busy_to_shrink(&app) {
            // look again soon instead of in 20 minutes
            next_look = Instant::now() + Duration::from_secs(60);
            continue;
        }
        let Ok(root) = lecture_folder(&app) else { continue };
        shrink::clear_half_made(&root);
        let is_open = |wav: &std::path::Path| open_sound().is_some_and(|open| open.file_name() == wav.file_name());
        for wav in shrink::waiting(&root, seconds_now(), open_sound().as_deref()) {
            if !SMALLER_RECORDINGS.load(SeqCst) || too_busy_to_shrink(&app) {
                next_look = Instant::now() + Duration::from_secs(60);
                break;
            }
            if gave_up.contains(&wav) || is_open(&wav) {
                continue;
            }
            let copy = match shrink::make_copy(&wav, &shrink::afconvert) {
                Ok(Some(copy)) => copy,
                Ok(None) => continue,
                Err(error) => {
                    eprintln!("[smaller] left {} as it is: {error}", wav.display());
                    gave_up.insert(wav);
                    continue;
                }
            };
            let swapped = {
                let _files = files_lock();
                // opened while its copy was being made: it waits for next time
                if is_open(&wav) {
                    if copy != shrink::smaller_file(&wav) {
                        let _ = std::fs::remove_file(&copy);
                    }
                    continue;
                }
                shrink::swap_in(&wav, &copy)
            };
            match swapped {
                Ok(saved) => {
                    eprintln!("[smaller] {} is {} MB smaller", wav.display(), saved / 1_000_000);
                    let _ = app.emit("recording-smaller", wav.display().to_string());
                }
                Err(error) => {
                    eprintln!("[smaller] left {} as it is: {error}", wav.display());
                    gave_up.insert(wav);
                }
            }
        }
    }
}

// the full speed switch on the Speech model screen
#[tauri::command]
fn set_full_speed(app: tauri::AppHandle, on: bool) -> Result<(), String> {
    models::save_full_speed(&models_folder(&app)?, on)?;
    FULL_SPEED.store(on, std::sync::atomic::Ordering::SeqCst);
    Ok(())
}

#[tauri::command]
fn model_status(app: tauri::AppHandle) -> Result<models::ModelStatus, String> {
    let mut status = models::status(&models_folder(&app)?, pro());
    status.free_during_beta = PRO_FREE_DURING_BETA && pro();
    Ok(status)
}

// downloads the model you picked (and the voice detector), then switches to it
#[tauri::command]
async fn download_model(app: tauri::AppHandle, choice: models::Choice) -> Result<(), String> {
    if !models::allowed(choice, pro()) {
        return Err(NEEDS_PRO.into());
    }
    let folder = models_folder(&app)?;
    let progress_app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        models::download(&folder, choice, |done, total| {
            let _ = progress_app.emit("download-progress", (done, total));
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

// switches between models that are already downloaded
#[tauri::command]
fn use_model(app: tauri::AppHandle, choice: models::Choice) -> Result<(), String> {
    if !models::allowed(choice, pro()) {
        return Err(NEEDS_PRO.into());
    }
    models::save_choice(&models_folder(&app)?, choice)
}

// the page has drawn its first screen
#[tauri::command]
fn window_ready(window: tauri::WebviewWindow) {
    let _ = window.show();
    let _ = window.set_focus();
}

// ⌥⌘M
fn mark_shortcut() -> Shortcut {
    Shortcut::new(Some(Modifiers::ALT | Modifiers::SUPER), Code::KeyM)
}

// --- free and Pro ---
// this repo builds the free version. the Pro version is a separate app that runs this
// same code through run_with_pro and adds its own features as a plugin

// Pro features are unlocked for everyone until the paid launch. turn this off then
pub const PRO_FREE_DURING_BETA: bool = true;

const NEEDS_PRO: &str = "That's part of Lecture Pro.";

static PRO: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

// the Pro app calls this when a pass starts or ends, so Most accurate follows along
pub fn set_pro(on: bool) {
    PRO.store(on, std::sync::atomic::Ordering::Relaxed);
}

fn pro() -> bool {
    PRO.load(std::sync::atomic::Ordering::Relaxed)
}

// each app passes in its own context (tauri.conf.json, icons, permissions) from its main.rs
pub fn run(context: tauri::Context<tauri::Wry>) {
    start(context, None)
}

pub fn run_with_pro(context: tauri::Context<tauri::Wry>, pro_features: tauri::plugin::TauriPlugin<tauri::Wry>) {
    start(context, Some(pro_features))
}

fn start(context: tauri::Context<tauri::Wry>, pro_features: Option<tauri::plugin::TauriPlugin<tauri::Wry>>) {
    // with Pro's plugin there, it decides (set_pro)
    set_pro(PRO_FREE_DURING_BETA);
    let mut builder = tauri::Builder::default();
    if let Some(pro_features) = pro_features {
        builder = builder.plugin(pro_features);
    }
    builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state() == ShortcutState::Pressed && shortcut == &mark_shortcut() {
                        // pressing it when not recording does nothing
                        let _ = add_mark(app);
                    }
                })
                .build(),
        )
        .manage(AppState::default())
        .setup(|app| {
            #[cfg(target_os = "macos")]
            if let Err(error) = use_our_quit(app.handle()) {
                eprintln!("couldn't set up the Quit item: {error}");
            }
            // works even when Lecture isn't the front window
            if let Err(error) = app.global_shortcut().register(mark_shortcut()) {
                eprintln!("couldn't register the mark shortcut: {error}");
            }
            // classes older than two weeks get smaller in the background, if that's on
            let shrinking = app.handle().clone();
            std::thread::spawn(move || keep_recordings_small(shrinking));
            // the window starts hidden and the page shows it once it has drawn (window_ready), so it
            // never opens as an empty grey box. if the page can't for some reason, it still shows
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_secs(6));
                if let Some(window) = handle.get_webview_window("main") {
                    let _ = window.show();
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            window_ready,
            start_recording,
            stop_recording,
            mark_moment,
            mic_level,
            mic_state,
            low_space,
            transcribe,
            retranscribe,
            cancel_transcribing,
            lecture_slides,
            attach_slides,
            attach_slides_data,
            remove_slides,
            slides_nearby,
            move_place,
            delete_lecture,
            change_back_fix,
            fix_word,
            keep_all_fixes,
            hide_lines,
            set_not_exam,
            math_view,
            exam_notes,
            course_exam_notes,
            choose_exam,
            import_media,
            pick_recordings,
            set_class_date,
            leftover_recordings,
            set_full_speed,
            sound_file,
            save_shared_page,
            set_smaller_recordings,
            smaller_recordings_status,
            already_imported,
            rename_exam,
            cross_check,
            sure_now,
            change_one_word,
            keep_fix,
            rename_lecture,
            move_lecture,
            save_order,
            course_settings,
            save_course,
            list_places,
            create_place,
            make_course,
            make_folder,
            rename_place,
            delete_place,
            list_lectures,
            open_lecture,
            search_lectures,
            export_lecture,
            model_status,
            download_model,
            use_model
        ])
        .on_menu_event(|app, event| {
            if event.id() == "quit" {
                quit_carefully(app);
            }
        })
        .on_window_event(|window, event| {
            // the red button (closing the window quits) during class or a transcription
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if busy_with_whisper(window.app_handle()) && !QUITTING.load(std::sync::atomic::Ordering::SeqCst) {
                    api.prevent_close();
                    quit_carefully(window.app_handle());
                }
            }
        })
        .build(context)
        .expect("error while running tauri application")
        .run(|app, event| {
            // anything else that asks to quit while whisper is busy
            if let tauri::RunEvent::ExitRequested { api, .. } = event {
                if busy_with_whisper(app) && !QUITTING.load(std::sync::atomic::Ordering::SeqCst) {
                    api.prevent_exit();
                    quit_carefully(app);
                }
            }
        });
}

#[cfg(test)]
mod slides_header_tests {
    use super::urlencoding_decode;
    use super::{start_transcribing_file, BUSY_TRANSCRIBING, TRANSCRIBING_FILE};

    #[test]
    fn only_one_file_transcribes_at_a_time() {
        let first = start_transcribing_file().expect("nothing else is transcribing");
        assert_eq!(start_transcribing_file().err().as_deref(), Some(BUSY_TRANSCRIBING));
        assert!(TRANSCRIBING_FILE.load(std::sync::atomic::Ordering::SeqCst));
        // done (or cancelled, or failed): the next one can start
        drop(first);
        assert!(!TRANSCRIBING_FILE.load(std::sync::atomic::Ordering::SeqCst));
        assert!(start_transcribing_file().is_ok());
    }

    #[test]
    fn decodes_the_lecture_header() {
        assert_eq!(urlencoding_decode("%2FUsers%2Fme%2FCalculus%202%2Flecture-1.wav"), "/Users/me/Calculus 2/lecture-1.wav");
        assert_eq!(urlencoding_decode("caf%C3%A9"), "café");
        // a stray % or a bad pair is kept as it is
        assert_eq!(urlencoding_decode("100%"), "100%");
        assert_eq!(urlencoding_decode("%zz"), "%zz");
    }
}
