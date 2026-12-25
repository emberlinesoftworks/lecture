use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::marks::MarkedRange;
use crate::transcriber::Segment;

#[derive(Serialize, Deserialize, Clone)]
pub struct Transcript {
    // a name you gave it in the sidebar. none means it shows the date it was recorded
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    // when the class actually was (unix seconds), if you set it. an import is dated the day
    // you add it, so a video of an October class would otherwise count as December. the file
    // name keeps the time it was added, since everything saved with a lecture is named after it
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub class_date: Option<u64>,
    pub lines: Vec<Segment>,
    pub marks: Vec<MarkedRange>,
}

// what the lecture list shows for each recording
#[derive(Serialize, Clone)]
pub struct LectureSummary {
    pub path: String,
    pub title: Option<String>,
    // the course or folder it's in ("Calculus 2/Homework"), none if it's loose
    pub folder: Option<String>,
    // when the class was: a date you set, or when it was recorded or added
    pub recorded_at: u64,
    // you set the class date yourself (so it can be put back)
    pub class_date_set: bool,
    pub duration_ms: i64,
    pub preview: String,
    pub mark_count: usize,
}

#[derive(Serialize)]
pub struct SearchHit {
    pub path: String,
    pub recorded_at: u64,
    pub line_index: usize,
    pub start_ms: i64,
    pub text: String,
}

// reads lecture-123.json next to lecture-123.wav. the first transcripts were saved
// as just a list of lines, so those still open (with no marks)
pub fn load_transcript(wav_path: &Path) -> Result<Transcript, String> {
    let json = fs::read_to_string(wav_path.with_extension("json"))
        .map_err(|e| format!("couldn't read transcript: {e}"))?;

    if let Ok(transcript) = serde_json::from_str::<Transcript>(&json) {
        return Ok(transcript);
    }
    let lines: Vec<Segment> = serde_json::from_str(&json).map_err(|e| format!("couldn't read transcript: {e}"))?;
    Ok(Transcript { title: None, class_date: None, lines, marks: Vec::new() })
}

// when the class was: the date you set, or the time it was recorded (or added)
pub fn class_time(wav_path: &Path, transcript: &Transcript) -> u64 {
    transcript.class_date.unwrap_or_else(|| recorded_at(wav_path))
}

// moves a lecture and everything saved with it (transcript, marks, exports) to the Trash,
// so it can still be put back from Finder if it was a mistake
// --- slides: the professor's PDF, kept next to the recording as <stem>.slides.pdf ---

// biggest PDF we'll take. a long deck with photos is tens of MB, this is plenty
const MOST_SLIDES_BYTES: usize = 300 * 1024 * 1024;

pub fn slides_file(wav_path: &Path) -> PathBuf {
    wav_path.with_extension("slides.pdf")
}

// saves the PDF with the lecture, over any slides it had (those go to the Trash first)
pub fn save_slides(wav_path: &Path, pdf: &[u8]) -> Result<PathBuf, String> {
    if !pdf.starts_with(b"%PDF") {
        return Err("That isn't a PDF".into());
    }
    if pdf.len() > MOST_SLIDES_BYTES {
        return Err("That PDF is too big (over 300 MB)".into());
    }
    let slides = slides_file(wav_path);
    if slides.exists() {
        move_to_trash(&slides)?;
    }
    write_safely(&slides, pdf)?;
    Ok(slides)
}

pub fn remove_slides(wav_path: &Path) -> Result<(), String> {
    let slides = slides_file(wav_path);
    if slides.exists() {
        move_to_trash(&slides)?;
    }
    Ok(())
}

// writes a whole file or nothing: into a .part file first, then swapped in. a plain write cut
// off by a crash or a forced quit leaves half a file, and half a transcript is no transcript
// (half a course file even reads as an empty one, and the next save makes that stick)
pub fn write_safely(path: &Path, contents: impl AsRef<[u8]>) -> Result<(), String> {
    let mut part = path.as_os_str().to_owned();
    part.push(".part");
    let part = PathBuf::from(part);
    fs::write(&part, contents).map_err(|e| e.to_string())?;
    // a transcript that changes is read fresh next time, whatever its time and size say
    if path.extension().is_some_and(|ext| ext == "json") {
        forget_kept(&path.with_extension("wav"));
    }
    fs::rename(&part, path).map_err(|e| {
        fs::remove_file(&part).ok();
        e.to_string()
    })
}

// --- transcripts kept in memory ---
// the lecture list, search and the exam notes read every transcript, and with hundreds of
// lectures reading them all from disk each time was the slow part. each one is kept after it's
// first read, and read again only when its file changed (its time or its size), or when the app
// wrote it

pub type Stamp = (Option<std::time::SystemTime>, u64);

static KEPT: std::sync::LazyLock<std::sync::Mutex<std::collections::HashMap<PathBuf, (Stamp, std::sync::Arc<Transcript>)>>> =
    std::sync::LazyLock::new(Default::default);

fn kept() -> std::sync::MutexGuard<'static, std::collections::HashMap<PathBuf, (Stamp, std::sync::Arc<Transcript>)>> {
    KEPT.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub fn stamp_of(path: &Path) -> Option<Stamp> {
    let meta = fs::metadata(path).ok()?;
    Some((meta.modified().ok(), meta.len()))
}

fn forget_kept(wav_path: &Path) {
    kept().remove(wav_path);
}

// the transcript, from memory when it hasn't changed. for reading only: anything that changes
// a transcript loads its own copy (load_transcript) and saves it
pub fn kept_transcript(wav_path: &Path) -> Result<std::sync::Arc<Transcript>, String> {
    let stamp = stamp_of(&wav_path.with_extension("json")).ok_or("This lecture doesn't have a transcript yet")?;
    if let Some((saved, transcript)) = kept().get(wav_path) {
        if *saved == stamp {
            return Ok(transcript.clone());
        }
    }
    let transcript = std::sync::Arc::new(load_transcript(wav_path)?);
    kept().insert(wav_path.to_path_buf(), (stamp, transcript.clone()));
    Ok(transcript)
}

// lectures that moved or went: their copies go, so memory doesn't keep growing
fn keep_only(lectures: &[PathBuf]) {
    let here: std::collections::HashSet<&PathBuf> = lectures.iter().collect();
    kept().retain(|path, _| here.contains(path));
}

// the times every lecture is named after, in every folder, so a new one never takes one.
// (Pro's notes and flashcards go by that name, so two lectures can't share it anywhere)
pub fn taken_times(root: &Path) -> std::collections::HashSet<u64> {
    lecture_files(root).iter().map(|wav| recorded_at(wav)).collect()
}

// recordings that never got a transcript: the app quit or crashed during class (or while
// transcribing an import). their sound is all there, but a recording cut off mid-class has a
// header that still says it's empty, so that's fixed first. returns the ones worth transcribing
// with how long they are. half-imported files and ones too short to hold anything are cleared away
pub fn leftover_recordings(root: &Path, recording_now: Option<&Path>) -> Vec<(PathBuf, i64)> {
    let mut leftovers = Vec::new();
    let mut folders = vec![root.to_path_buf()];
    folders.extend(list_places(root).into_iter().map(|place| root.join(place.path)));
    for folder in folders {
        let Ok(entries) = fs::read_dir(&folder) else { continue };
        for path in entries.filter_map(|entry| entry.ok().map(|entry| entry.path())) {
            // an import that never finished reading its file
            if path.extension().is_some_and(|ext| ext == "importing") {
                fs::remove_file(&path).ok();
            }
        }
        for wav in recordings_in(&folder) {
            // one kept smaller is never a leftover, even if its transcript went missing
            if wav.with_extension("json").exists() || wav.with_extension("m4a").exists() || Some(wav.as_path()) == recording_now {
                continue;
            }
            if repair_wav_header(&wav).is_err() {
                continue;
            }
            match audio_length_ms(&wav) {
                // a second or less: Record pressed by mistake, or a crash right away
                Some(length_ms) if length_ms > 1000 => leftovers.push((wav, length_ms)),
                _ => {
                    move_to_trash(&wav).ok();
                }
            }
        }
    }
    leftovers
}

// a WAV's header says how long the sound is, and it's only filled in when recording stops.
// this sets it from the file's real size. a header that's already right is left alone
pub fn repair_wav_header(wav_path: &Path) -> Result<(), String> {
    use std::io::{Read, Seek, SeekFrom, Write};
    let mut file = fs::OpenOptions::new().read(true).write(true).open(wav_path).map_err(|e| e.to_string())?;
    let mut length = file.metadata().map_err(|e| e.to_string())?.len();
    let mut start = [0u8; 12];
    file.read_exact(&mut start).map_err(|e| e.to_string())?;
    if &start[0..4] != b"RIFF" || &start[8..12] != b"WAVE" {
        return Err("not a WAV file".into());
    }
    // walk the chunks to the sound ("data")
    let mut at = 12u64;
    loop {
        let mut chunk = [0u8; 8];
        file.seek(SeekFrom::Start(at)).map_err(|e| e.to_string())?;
        file.read_exact(&mut chunk).map_err(|_| "no sound in this file".to_string())?;
        let size = u32::from_le_bytes([chunk[4], chunk[5], chunk[6], chunk[7]]) as u64;
        if &chunk[0..4] == b"data" {
            let sound_start = at + 8;
            // whole 16-bit samples only
            if (length - sound_start) % 2 == 1 {
                length -= 1;
                file.set_len(length).map_err(|e| e.to_string())?;
            }
            let sound = (length - sound_start) as u32;
            if size == sound as u64 {
                return Ok(());
            }
            file.seek(SeekFrom::Start(4)).map_err(|e| e.to_string())?;
            file.write_all(&((length - 8) as u32).to_le_bytes()).map_err(|e| e.to_string())?;
            file.seek(SeekFrom::Start(at + 4)).map_err(|e| e.to_string())?;
            file.write_all(&sound.to_le_bytes()).map_err(|e| e.to_string())?;
            return Ok(());
        }
        at += 8 + size + size % 2;
        if at >= length {
            return Err("no sound in this file".into());
        }
    }
}

pub fn delete_lecture(wav_path: &Path) -> Result<(), String> {
    for file in saved_with(wav_path) {
        move_to_trash(&file)?;
    }
    Ok(())
}

// every file that belongs to one lecture. the recording comes last, so if something
// goes wrong partway it still shows up in the list
fn saved_with(wav_path: &Path) -> Vec<PathBuf> {
    [
        wav_path.with_extension("json"),
        wav_path.with_extension("marks.json"),
        wav_path.with_extension("before.json"),
        wav_path.with_extension("original.json"),
        wav_path.with_extension("md"),
        wav_path.with_extension("slides.pdf"),
        // the sound, when the lecture's kept smaller (shrink.rs)
        wav_path.with_extension("m4a"),
        wav_path.to_path_buf(),
    ]
    .into_iter()
    .filter(|file| file.exists())
    .collect()
}

// runs a course's word fixes over every lecture already in its folder, returns how many changed.
// the first time a transcript gets changed this way its untouched version is kept as
// .original.json, so nothing whisper heard is ever lost
pub fn fix_words_in_folder(folder: &Path, course: &crate::courses::Course) -> Result<usize, String> {
    let mut changed = 0;
    for wav_path in recordings_in_and_below(folder) {
        let Ok(transcript) = load_transcript(&wav_path) else { continue };
        if fix_lecture(&wav_path, transcript, course)?.1 {
            changed += 1;
        }
    }
    Ok(changed)
}

// fixes one lecture's words and saves it if anything changed.
// the first time, the untouched transcript is kept next to it as .original.json
pub fn fix_lecture(
    wav_path: &Path,
    mut transcript: Transcript,
    course: &crate::courses::Course,
) -> Result<(Transcript, bool), String> {
    let before: Vec<String> = transcript.lines.iter().map(|line| line.text.clone()).collect();
    crate::courses::fix_words(course, &mut transcript.lines);
    if transcript.lines.iter().map(|line| &line.text).eq(before.iter()) {
        return Ok((transcript, false));
    }

    let json_path = wav_path.with_extension("json");
    let original = wav_path.with_extension("original.json");
    if !original.exists() {
        fs::copy(&json_path, &original).map_err(|e| e.to_string())?;
    }
    let json = serde_json::to_string_pretty(&transcript).map_err(|e| e.to_string())?;
    write_safely(&json_path, json)?;
    Ok((transcript, true))
}

// --- organizing: names and folders ---
// folders are real folders inside Documents/Lecture, so Finder shows the same thing the app does

pub fn rename_lecture(wav_path: &Path, title: &str) -> Result<(), String> {
    let mut transcript = load_transcript(wav_path)?;
    let title = title.trim();
    // clearing the name goes back to showing the date
    transcript.title = (!title.is_empty()).then(|| title.chars().take(120).collect());
    let json = serde_json::to_string_pretty(&transcript).map_err(|e| e.to_string())?;
    write_safely(&wav_path.with_extension("json"), json)
}

// moves a lecture and everything saved with it into another folder, returns where the recording ended up
pub fn move_lecture(wav_path: &Path, to_folder: &Path) -> Result<PathBuf, String> {
    let file_name = wav_path.file_name().ok_or("That isn't a lecture")?;
    let new_path = to_folder.join(file_name);
    if new_path == wav_path {
        return Ok(new_path);
    }
    if new_path.exists() {
        return Err("A lecture with that name is already in there".into());
    }

    for file in saved_with(wav_path) {
        let name = file.file_name().ok_or("That isn't a lecture")?;
        fs::rename(&file, to_folder.join(name)).map_err(|e| e.to_string())?;
    }
    Ok(new_path)
}

// where a recording is now: still there, or in whatever folder it's been moved to since. file names
// are unique in the whole library. none if it was deleted
pub fn where_is(root: &Path, wav_path: &Path) -> Option<PathBuf> {
    if wav_path.is_file() {
        return Some(wav_path.to_path_buf());
    }
    let name = wav_path.file_name()?;
    std::iter::once(root.to_path_buf()).chain(folders_inside(root)).map(|folder| folder.join(name)).find(|found| found.is_file())
}

// the same bytes in both. different sizes settles it without opening them, and the rest is read a
// piece at a time, so a course full of big slide PDFs never has to fit in memory
pub fn same_file(a: impl AsRef<Path>, b: impl AsRef<Path>) -> bool {
    let same = || -> std::io::Result<bool> {
        let (mut a, mut b) = (fs::File::open(&a)?, fs::File::open(&b)?);
        let size = a.metadata()?.len();
        if size != b.metadata()?.len() {
            return Ok(false);
        }
        let (mut from_a, mut from_b) = (vec![0; 64 * 1024], vec![0; 64 * 1024]);
        let mut left = size;
        while left > 0 {
            let piece = left.min(from_a.len() as u64) as usize;
            std::io::Read::read_exact(&mut a, &mut from_a[..piece])?;
            std::io::Read::read_exact(&mut b, &mut from_b[..piece])?;
            if from_a[..piece] != from_b[..piece] {
                return Ok(false);
            }
            left -= piece as u64;
        }
        Ok(true)
    };
    same().unwrap_or(false)
}

// --- courses and folders ---
// both are real folders inside Documents/Lecture, so Finder shows the same thing the app does.
// a course is a folder with a .course.json in it (its subject and words). courses only sit at
// the top, and folders go three deep at most, like a course, its units and their sections
// (Calculus 2/Unit 6/6.1)

#[derive(Serialize, Debug, PartialEq)]
pub struct Place {
    // "Calculus 2" or "Calculus 2/Homework"
    pub path: String,
    pub name: String,
    pub course: bool,
}

pub fn is_course(folder: &Path) -> bool {
    folder.join(".course.json").exists()
}

// course, unit, section
pub const MOST_FOLDERS: usize = 3;

// the course a lecture belongs to, if any (it can be in the course or any folder inside it).
// courses are only at the top, so it never has to look more than three folders up
pub fn course_for(wav_path: &Path) -> Option<PathBuf> {
    wav_path.ancestors().skip(1).take(MOST_FOLDERS).find(|dir| is_course(dir)).map(Path::to_path_buf)
}

// every folder inside this one, all the way down, each one followed by the folders inside it.
// it stops at three deep, so a folder someone nests further in Finder (or a link that loops)
// can't send it on forever
pub fn folders_inside(folder: &Path) -> Vec<PathBuf> {
    fn walk(folder: &Path, levels_left: usize, found: &mut Vec<PathBuf>) {
        if levels_left == 0 {
            return;
        }
        for name in subfolders(folder) {
            let inner = folder.join(name);
            found.push(inner.clone());
            walk(&inner, levels_left - 1, found);
        }
    }
    let mut found = Vec::new();
    walk(folder, MOST_FOLDERS, &mut found);
    found
}

// the folder's own recordings and the ones in every folder inside it
pub fn recordings_in_and_below(folder: &Path) -> Vec<PathBuf> {
    let mut wavs = recordings_in(folder);
    for inner in folders_inside(folder) {
        wavs.extend(recordings_in(&inner));
    }
    wavs
}

// how many levels of folders a folder has inside it: 0 for none, 1 for Unit 6/6.1
fn levels_inside(folder: &Path) -> usize {
    folders_inside(folder)
        .iter()
        .filter_map(|inner| inner.strip_prefix(folder).ok())
        .map(|inside| inside.components().count())
        .max()
        .unwrap_or(0)
}

pub(crate) fn subfolders(folder: &Path) -> Vec<String> {
    let Ok(entries) = fs::read_dir(folder) else { return Vec::new() };
    let mut names: Vec<String> = entries
        .filter_map(|entry| entry.ok())
        .filter(|entry| entry.path().is_dir())
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .filter(|name| !name.starts_with('.'))
        .collect();
    names.sort_by_key(|name| name.to_lowercase());
    names
}

// every course and folder, each one followed by the folders inside it
pub fn list_places(root: &Path) -> Vec<Place> {
    folders_inside(root)
        .into_iter()
        .filter_map(|folder| {
            let parts: Vec<String> =
                folder.strip_prefix(root).ok()?.iter().map(|part| part.to_string_lossy().into_owned()).collect();
            // only one at the top can be a course
            let course = parts.len() == 1 && is_course(&folder);
            Some(Place { path: parts.join("/"), name: parts.last()?.clone(), course })
        })
        .collect()
}

const TOO_DEEP: &str = "Folders go three deep at most, like Calculus 2 › Unit 6 › 6.1";

// folder names become real folders in Finder, so keep them to things Finder is happy with
pub fn check_folder_name(name: &str) -> Result<String, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("Give it a name".into());
    }
    if name.chars().count() > 60 {
        return Err("That name is a bit long, keep it under 60 characters".into());
    }
    if name.starts_with('.') || name.contains(['/', '\\', ':']) {
        return Err("Names can't start with a dot or have / or : in them".into());
    }
    Ok(name.to_string())
}

// a course or folder path like "Calculus 2/Unit 6/6.1", at most three deep
pub fn check_place(path: &str) -> Result<String, String> {
    let parts: Vec<&str> = path.split('/').collect();
    if parts.len() > MOST_FOLDERS {
        return Err(TOO_DEEP.into());
    }
    let checked: Result<Vec<String>, String> = parts.into_iter().map(check_folder_name).collect();
    Ok(checked?.join("/"))
}

// parent: none makes it at the top. returns its path
pub fn create_place(root: &Path, parent: Option<&str>, name: &str, course: bool) -> Result<String, String> {
    let name = check_folder_name(name)?;
    let path = match parent {
        Some(parent) => {
            let parent = check_place(parent)?;
            if course {
                return Err("A course can't go inside another course or folder".into());
            }
            if parent.split('/').count() >= MOST_FOLDERS {
                return Err(TOO_DEEP.into());
            }
            if !root.join(&parent).is_dir() {
                return Err(format!("{parent} isn't there anymore"));
            }
            format!("{parent}/{name}")
        }
        None => name.clone(),
    };

    let folder = root.join(&path);
    if folder.exists() {
        return Err(format!("There's already one called {name}"));
    }
    fs::create_dir_all(&folder).map_err(|e| e.to_string())?;
    if course {
        crate::courses::save_course(&folder, &crate::courses::Course::default())?;
    }
    Ok(path)
}

// --- the order you dragged lectures into ---
// kept in a hidden file in the Lecture folder: for each folder ("" is the main list),
// the recordings' file names from top to bottom

fn order_path(root: &Path) -> PathBuf {
    root.join(".lecture-order.json")
}

fn load_order(root: &Path) -> HashMap<String, Vec<String>> {
    fs::read_to_string(order_path(root))
        .ok()
        .and_then(|json| serde_json::from_str(&json).ok())
        .unwrap_or_default()
}

fn write_order(root: &Path, order: &HashMap<String, Vec<String>>) -> Result<(), String> {
    let json = serde_json::to_string_pretty(order).map_err(|e| e.to_string())?;
    write_safely(&order_path(root), json)
}

// folder: none is the main list. files: recording file names, top to bottom
pub fn save_order(root: &Path, folder: Option<&str>, files: Vec<String>) -> Result<(), String> {
    let mut order = load_order(root);
    order.insert(folder.unwrap_or("").to_string(), files);
    write_order(root, &order)
}

// renames a course or folder, returns its new path. its lectures keep their order
pub fn rename_place(root: &Path, path: &str, new_name: &str) -> Result<String, String> {
    let path = check_place(path)?;
    let new_name = check_folder_name(new_name)?;
    let new_path = match path.rsplit_once('/') {
        Some((parent, _)) => format!("{parent}/{new_name}"),
        None => new_name.clone(),
    };
    if new_path == path {
        return Ok(new_path);
    }
    if root.join(&new_path).exists() {
        return Err(format!("There's already one called {new_name}"));
    }
    fs::rename(root.join(&path), root.join(&new_path)).map_err(|e| e.to_string())?;

    let mut order = load_order(root);
    let moved: Vec<String> = order.keys().filter(|key| **key == path || key.starts_with(&format!("{path}/"))).cloned().collect();
    for key in moved {
        if let Some(files) = order.remove(&key) {
            order.insert(format!("{new_path}{}", &key[path.len()..]), files);
        }
    }
    write_order(root, &order)?;
    Ok(new_path)
}

// moves a folder into a course or another folder (into: Some), or back out to the top (None).
// returns its new path. courses stay at the top, and a folder goes in only if it and the folders
// inside it still fit three deep (Unit 6 with its sections can go into Calculus 2, not into
// Calculus 2/Homework). its lectures keep their order, the ones in its folders too
pub fn move_place(root: &Path, path: &str, into: Option<&str>) -> Result<String, String> {
    let path = check_place(path)?;
    let name = path.rsplit('/').next().unwrap_or(&path).to_string();
    let folder = root.join(&path);
    if !folder.is_dir() {
        return Err(format!("{name} isn't there anymore"));
    }
    let new_path = match into {
        Some(into) => {
            let into = check_place(into)?;
            if into == path {
                return Ok(path);
            }
            if into.starts_with(&format!("{path}/")) {
                return Err(format!("{name} can't go inside one of its own folders"));
            }
            if !path.contains('/') && is_course(&folder) {
                return Err(format!("{name} is a course, and courses stay at the top"));
            }
            let levels = into.split('/').count() + 1 + levels_inside(&folder);
            if levels > MOST_FOLDERS {
                return Err(if levels_inside(&folder) > 0 {
                    format!("{name} has folders inside it, so it can't go that deep. {TOO_DEEP}")
                } else {
                    TOO_DEEP.to_string()
                });
            }
            if !root.join(&into).is_dir() {
                return Err(format!("{into} isn't there anymore"));
            }
            format!("{into}/{name}")
        }
        None => name.clone(),
    };
    if new_path == path {
        return Ok(path);
    }
    if root.join(&new_path).exists() {
        return Err(format!("There's already one called {name} in there"));
    }
    fs::rename(&folder, root.join(&new_path)).map_err(|e| e.to_string())?;

    // the folders inside it moved along, so their order goes with them
    let mut order = load_order(root);
    let moved: Vec<String> = order.keys().filter(|key| **key == path || key.starts_with(&format!("{path}/"))).cloned().collect();
    for key in moved {
        if let Some(files) = order.remove(&key) {
            order.insert(format!("{new_path}{}", &key[path.len()..]), files);
        }
    }
    write_order(root, &order)?;
    Ok(new_path)
}

// removes a course or folder. its lectures (and the ones in folders inside it) go up a level
// first, so nothing gets deleted
pub fn delete_place(root: &Path, path: &str) -> Result<(), String> {
    let path = check_place(path)?;
    let folder = root.join(&path);
    let up = folder.parent().ok_or("That isn't a folder")?.to_path_buf();

    for wav_path in recordings_in_and_below(&folder) {
        move_lecture(&wav_path, &up)?;
    }

    // the deepest folders go first, so each one is empty when it's removed
    let mut inner = folders_inside(&folder);
    inner.sort_by_key(|dir| std::cmp::Reverse(dir.components().count()));
    inner.push(folder.clone());
    let _ = fs::remove_file(folder.join(".course.json"));
    for dir in &inner {
        let _ = fs::remove_file(dir.join(".DS_Store"));
        fs::remove_dir(dir).map_err(|_| format!("{} has other files in it, so it was left alone in Finder", file_name(dir)))?;
    }

    let mut order = load_order(root);
    order.retain(|key, _| *key != path && !key.starts_with(&format!("{path}/")));
    write_order(root, &order)
}

#[cfg(target_os = "macos")]
fn move_to_trash(path: &Path) -> Result<(), String> {
    use objc2_foundation::{NSFileManager, NSString, NSURL};

    let url = NSURL::fileURLWithPath(&NSString::from_str(&path.to_string_lossy()));
    NSFileManager::defaultManager()
        .trashItemAtURL_resultingItemURL_error(&url, None)
        .map_err(|_| format!("Couldn't move {} to the Trash", file_name(path)))
}

// no Trash to use yet off the Mac (Windows comes later), so just delete
#[cfg(not(target_os = "macos"))]
fn move_to_trash(path: &Path) -> Result<(), String> {
    fs::remove_file(path).map_err(|_| format!("Couldn't delete {}", file_name(path)))
}

fn file_name(path: &Path) -> String {
    path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default()
}

// how long the recording really is, from the wav header (only reads a few bytes).
// the last line's end time can be off by a few seconds since nothing is said at the very end
pub fn audio_length_ms(wav_path: &Path) -> Option<i64> {
    // one kept smaller (Settings) has its sound in the .m4a
    if crate::shrink::is_smaller(wav_path) {
        return crate::shrink::length_ms(wav_path);
    }
    let reader = hound::WavReader::open(wav_path).ok()?;
    let rate = reader.spec().sample_rate as i64;
    (rate > 0).then(|| reader.duration() as i64 * 1000 / rate)
}

// every recording in the folder that has a transcript, newest first
pub fn list_lectures(folder: &Path) -> Vec<LectureSummary> {
    let files = lecture_files(folder);
    keep_only(&files);
    let mut lectures: Vec<LectureSummary> = files
        .into_iter()
        .filter_map(|wav_path| {
            let transcript = kept_transcript(&wav_path).ok()?;
            Some(LectureSummary {
                path: wav_path.display().to_string(),
                title: transcript.title.clone(),
                folder: place_of(folder, &wav_path),
                // shown and sorted by when the class was. the file's own time is in its path
                recorded_at: class_time(&wav_path, &transcript),
                class_date_set: transcript.class_date.is_some(),
                duration_ms: audio_length_ms(&wav_path)
                    .unwrap_or_else(|| transcript.lines.last().map(|line| line.end_ms).unwrap_or(0)),
                preview: transcript.lines.iter().find(|line| !line.hidden).map(|line| line.text.clone()).unwrap_or_default(),
                mark_count: transcript.marks.len(),
            })
        })
        .collect();

    // newest first, then whatever order you dragged them into. anything not placed
    // yet (a new recording) goes on top
    lectures.sort_by(|a, b| b.recorded_at.cmp(&a.recorded_at));
    let order = load_order(folder);
    lectures.sort_by_key(|lecture| {
        let file = Path::new(&lecture.path).file_name().map(|name| name.to_string_lossy().into_owned());
        order
            .get(lecture.folder.as_deref().unwrap_or(""))
            .and_then(|names| names.iter().position(|name| Some(name) == file.as_ref()))
            .map_or(0, |position| position + 1)
    });
    lectures
}

// finds the words in every transcript (not case sensitive), newest lectures first
pub fn search(folder: &Path, query: &str) -> Vec<SearchHit> {
    let query = query.trim().to_lowercase();
    if query.is_empty() {
        return Vec::new();
    }

    let mut hits = Vec::new();
    for lecture in list_lectures(folder) {
        let Ok(transcript) = kept_transcript(Path::new(&lecture.path)) else { continue };

        for (line_index, line) in transcript.lines.iter().enumerate() {
            if !line.hidden && line.text.to_lowercase().contains(&query) {
                hits.push(SearchHit {
                    path: lecture.path.clone(),
                    recorded_at: lecture.recorded_at,
                    line_index,
                    start_ms: line.start_ms,
                    text: line.text.clone(),
                });
            }
        }
        // plenty for a list, and keeps it fast
        if hits.len() >= 200 {
            break;
        }
    }
    hits
}

// writes lecture-123.md next to the recording and returns its path
// a lecture in a course whose subject is math
pub fn is_math(wav_path: &Path) -> bool {
    course_for(wav_path).is_some_and(|folder| crate::courses::load_course(&folder).subject.as_deref() == Some("math"))
}

// hides or brings back lines first to last
pub fn set_hidden(wav_path: &Path, first: usize, last: usize, hidden: bool) -> Result<Transcript, String> {
    let mut transcript = load_transcript(wav_path)?;
    if first > last || last >= transcript.lines.len() {
        return Err("Those lines aren't there anymore".into());
    }
    for line in &mut transcript.lines[first..=last] {
        line.hidden = hidden;
    }
    let json = serde_json::to_string_pretty(&transcript).map_err(|e| e.to_string())?;
    write_safely(&wav_path.with_extension("json"), json)?;
    Ok(transcript)
}

// you said a line isn't about the exam, or that it is after all
pub fn set_not_exam(wav_path: &Path, line: usize, not_exam: bool) -> Result<Transcript, String> {
    let mut transcript = load_transcript(wav_path)?;
    transcript.lines.get_mut(line).ok_or("That line isn't in this lecture")?.not_exam = not_exam;
    let json = serde_json::to_string_pretty(&transcript).map_err(|e| e.to_string())?;
    write_safely(&wav_path.with_extension("json"), json)?;
    Ok(transcript)
}

// export_markdown with math on writes spoken math the way it's written ("6 × sin²(0)")
pub fn export_markdown(wav_path: &Path, title: &str, math: bool) -> Result<PathBuf, String> {
    let mut transcript = load_transcript(wav_path)?;
    if math {
        for line in &mut transcript.lines {
            line.text = crate::mathtext::to_math(&line.text);
        }
    }
    let mut markdown = format!("# {title}\n\n");

    if !transcript.marks.is_empty() {
        markdown.push_str("## Your marks\n\n");
        for mark in &transcript.marks {
            let first_shown = (mark.first_line..=mark.last_line).find_map(|index| transcript.lines.get(index).filter(|line| !line.hidden));
            if let Some(line) = first_shown {
                markdown.push_str(&format!("- **[{}]** {}\n", format_time(line.start_ms), line.text));
            }
        }
        markdown.push('\n');
    }

    let notes = crate::emphasis::find(&transcript.lines);
    if !notes.is_empty() {
        markdown.push_str("## About the exam\n\n");
        for note in &notes {
            let said = crate::emphasis::said_in(&transcript.lines, note);
            let label = if note.not_on_exam { " (not on the exam)" } else { "" };
            markdown.push_str(&format!("- **[{}]**{label} {}\n", format_time(transcript.lines[note.first_line].start_ms), said));
        }
        markdown.push('\n');
    }

    markdown.push_str("## Transcript\n\n");
    for (index, line) in transcript.lines.iter().enumerate() {
        if line.hidden {
            continue;
        }
        // marked stretches are bold so they stand out when skimming
        let marked = transcript
            .marks
            .iter()
            .any(|mark| index >= mark.first_line && index <= mark.last_line);
        let text = if marked { format!("**{}**", line.text) } else { line.text.clone() };
        markdown.push_str(&format!("[{}] {}\n\n", format_time(line.start_ms), text));
    }

    let markdown_path = wav_path.with_extension("md");
    fs::write(&markdown_path, markdown).map_err(|e| format!("couldn't save export: {e}"))?;
    Ok(markdown_path)
}

// lectures sit in the Lecture folder, in a course or folder, or in a folder inside one
// (Calculus 2/Homework/lecture-123.wav)
fn lecture_files(root: &Path) -> Vec<PathBuf> {
    let mut files = recordings_in(root);
    for place in list_places(root) {
        files.extend(recordings_in(&root.join(&place.path)));
    }
    files
}

// "Calculus 2/Homework" for a lecture in there, none if it's loose
fn place_of(root: &Path, wav_path: &Path) -> Option<String> {
    let relative = wav_path.parent()?.strip_prefix(root).ok()?;
    let parts: Vec<String> = relative.iter().map(|part| part.to_string_lossy().into_owned()).collect();
    (!parts.is_empty()).then(|| parts.join("/"))
}

// only Lecture's own recordings (lecture-<time>.wav). any other WAV that ends up in the folder
// is yours, not a lecture: a test file got taken for a class that crashed and transcribed (Dec 6)
pub fn recordings_in(folder: &Path) -> Vec<PathBuf> {
    let Ok(entries) = fs::read_dir(folder) else { return Vec::new() };
    entries
        .filter_map(|entry| entry.ok().map(|entry| entry.path()))
        .filter(|path| path.extension().is_some_and(|ext| ext == "wav") && recorded_at(path) > 0)
        .collect()
}

// recordings are named lecture-<unix seconds>.wav
pub fn recorded_at(wav_path: &Path) -> u64 {
    wav_path
        .file_stem()
        .and_then(|stem| stem.to_str())
        .and_then(|stem| stem.strip_prefix("lecture-"))
        .and_then(|seconds| seconds.parse().ok())
        .unwrap_or(0)
}

// 03:25, or 1:03:25 once it passes an hour (same as the window)
fn format_time(ms: i64) -> String {
    let total_seconds = ms.max(0) / 1000;
    let (hours, minutes, seconds) = (total_seconds / 3600, total_seconds / 60 % 60, total_seconds % 60);
    if hours > 0 {
        format!("{hours}:{minutes:02}:{seconds:02}")
    } else {
        format!("{minutes:02}:{seconds:02}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_kept_transcript_is_read_again_when_it_changes() {
        let folder = std::env::temp_dir().join(format!("lecture-kept-{}", std::process::id()));
        let _ = fs::remove_dir_all(&folder);
        fs::create_dir_all(&folder).unwrap();
        let wav = folder.join("lecture-1700000000.wav");
        fs::write(wav.with_extension("json"), r#"{"lines":[{"start_ms":0,"end_ms":1000,"text":"first"}],"marks":[]}"#).unwrap();
        assert_eq!(kept_transcript(&wav).unwrap().lines[0].text, "first");
        // written by the app: read fresh
        write_safely(&wav.with_extension("json"), r#"{"lines":[{"start_ms":0,"end_ms":1000,"text":"again"}],"marks":[]}"#).unwrap();
        assert_eq!(kept_transcript(&wav).unwrap().lines[0].text, "again");
        // changed some other way (a different size): read fresh too
        fs::write(wav.with_extension("json"), r#"{"lines":[{"start_ms":0,"end_ms":1000,"text":"third time"}],"marks":[]}"#).unwrap();
        assert_eq!(kept_transcript(&wav).unwrap().lines[0].text, "third time");
        let _ = fs::remove_dir_all(&folder);
    }

    fn empty_folder(name: &str) -> PathBuf {
        let folder = std::env::temp_dir().join(format!("lecture-organize-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&folder);
        fs::create_dir_all(&folder).unwrap();
        folder
    }

    fn save_lecture(folder: &Path, seconds: u64) -> PathBuf {
        let wav = folder.join(format!("lecture-{seconds}.wav"));
        fs::write(&wav, b"").unwrap();
        let transcript = Transcript { title: None, class_date: None, lines: vec![line(0, "Hello.")], marks: Vec::new() };
        fs::write(wav.with_extension("json"), serde_json::to_string(&transcript).unwrap()).unwrap();
        fs::write(wav.with_extension("marks.json"), "[]").unwrap();
        wav
    }

    #[test]
    fn slides_are_saved_moved_and_deleted_with_the_lecture() {
        let folder = std::env::temp_dir().join(format!("slides-test-{}", std::process::id()));
        let other = folder.join("Calculus 2");
        fs::create_dir_all(&other).unwrap();
        let wav = folder.join("lecture-100.wav");
        fs::write(&wav, b"RIFF").unwrap();

        assert!(save_slides(&wav, b"not a pdf").is_err());
        let slides = save_slides(&wav, b"%PDF-1.7 one").unwrap();
        assert_eq!(slides, folder.join("lecture-100.slides.pdf"));
        // a second PDF replaces the first
        save_slides(&wav, b"%PDF-1.7 two").unwrap();
        assert_eq!(fs::read(&slides).unwrap(), b"%PDF-1.7 two");

        let moved = move_lecture(&wav, &other).unwrap();
        assert!(slides_file(&moved).exists());
        assert!(!slides.exists());

        remove_slides(&moved).unwrap();
        assert!(!slides_file(&moved).exists());
        // removing when there are none is fine
        remove_slides(&moved).unwrap();
        fs::remove_dir_all(&folder).unwrap();
    }

    #[test]
    fn lectures_in_folders_show_up_with_their_folder() {
        let root = empty_folder("in-folders");
        save_lecture(&root, 100);
        create_place(&root, None, "Calculus 2", false).unwrap();
        save_lecture(&root.join("Calculus 2"), 200);

        let lectures = list_lectures(&root);
        assert_eq!(lectures.len(), 2);
        assert_eq!(lectures[0].folder.as_deref(), Some("Calculus 2"));
        assert_eq!(lectures[1].folder, None);
        assert_eq!(list_places(&root), [Place { path: "Calculus 2".into(), name: "Calculus 2".into(), course: false }]);
    }

    #[test]
    fn moving_a_lecture_takes_its_transcript_and_marks_along() {
        let root = empty_folder("move");
        let wav = save_lecture(&root, 100);
        create_place(&root, None, "Biology", false).unwrap();

        let moved = move_lecture(&wav, &root.join("Biology")).unwrap();
        assert!(moved.exists());
        assert!(moved.with_extension("json").exists());
        assert!(moved.with_extension("marks.json").exists());
        assert!(!wav.exists());
    }

    #[test]
    fn renaming_keeps_the_transcript_and_clearing_goes_back_to_the_date() {
        let root = empty_folder("rename");
        let wav = save_lecture(&root, 100);

        rename_lecture(&wav, "  Taylor series  ").unwrap();
        let transcript = load_transcript(&wav).unwrap();
        assert_eq!(transcript.title.as_deref(), Some("Taylor series"));
        assert_eq!(transcript.lines.len(), 1);

        rename_lecture(&wav, "").unwrap();
        assert_eq!(load_transcript(&wav).unwrap().title, None);
    }

    #[test]
    fn dragged_order_is_kept_and_new_recordings_go_on_top() {
        let root = empty_folder("order");
        save_lecture(&root, 100);
        save_lecture(&root, 200);
        save_lecture(&root, 300);
        let names = |root: &Path| list_lectures(root).iter().map(|l| l.recorded_at).collect::<Vec<_>>();

        // newest first by default
        assert_eq!(names(&root), [300, 200, 100]);

        // drag the oldest to the top
        save_order(&root, None, vec!["lecture-100.wav".into(), "lecture-300.wav".into(), "lecture-200.wav".into()]).unwrap();
        assert_eq!(names(&root), [100, 300, 200]);

        // a new recording shows up above them
        save_lecture(&root, 400);
        assert_eq!(names(&root), [400, 100, 300, 200]);
    }

    #[test]
    fn renaming_a_folder_keeps_its_order() {
        let root = empty_folder("order-rename");
        create_place(&root, None, "Bio", false).unwrap();
        save_lecture(&root.join("Bio"), 100);
        save_lecture(&root.join("Bio"), 200);
        save_order(&root, Some("Bio"), vec!["lecture-100.wav".into(), "lecture-200.wav".into()]).unwrap();

        rename_place(&root, "Bio", "Biology").unwrap();
        let order: Vec<u64> = list_lectures(&root).iter().map(|l| l.recorded_at).collect();
        assert_eq!(order, [100, 200]);
    }

    #[test]
    fn course_words_fix_old_lectures_and_keep_the_original() {
        use crate::courses::{Course, CourseWord};
        let root = empty_folder("course-fix");
        create_place(&root, None, "Math", false).unwrap();
        let folder = root.join("Math");
        let wav = folder.join("lecture-100.wav");
        fs::write(&wav, b"").unwrap();
        let transcript = Transcript { title: None, class_date: None, lines: vec![line(0, "The Gordon series.")], marks: Vec::new() };
        fs::write(wav.with_extension("json"), serde_json::to_string(&transcript).unwrap()).unwrap();

        let course = Course { words: vec![CourseWord { word: "Maclaurin".into(), heard_as: vec!["Gordon".into()] }], ..Default::default() };
        assert_eq!(fix_words_in_folder(&folder, &course).unwrap(), 1);
        assert_eq!(load_transcript(&wav).unwrap().lines[0].text, "The Maclaurin series.");
        assert!(fs::read_to_string(wav.with_extension("original.json")).unwrap().contains("Gordon"));

        // nothing left to fix the second time
        assert_eq!(fix_words_in_folder(&folder, &course).unwrap(), 0);
    }

    #[test]
    fn courses_hold_folders_but_not_other_courses() {
        let root = empty_folder("places");
        assert_eq!(create_place(&root, None, "Calculus 2", true).unwrap(), "Calculus 2");
        assert_eq!(create_place(&root, Some("Calculus 2"), "Homework", false).unwrap(), "Calculus 2/Homework");
        create_place(&root, None, "Old notes", false).unwrap();

        assert!(create_place(&root, Some("Calculus 2"), "Calc", true).is_err());
        assert_eq!(create_place(&root, Some("Calculus 2/Homework"), "Week 1", false).unwrap(), "Calculus 2/Homework/Week 1");
        assert!(create_place(&root, Some("Calculus 2/Homework/Week 1"), "Too deep", false).is_err());

        let places = list_places(&root);
        let summary: Vec<(&str, bool)> = places.iter().map(|p| (p.path.as_str(), p.course)).collect();
        assert_eq!(
            summary,
            [("Calculus 2", true), ("Calculus 2/Homework", false), ("Calculus 2/Homework/Week 1", false), ("Old notes", false)]
        );
    }

    #[test]
    fn lectures_in_a_folder_inside_a_course_belong_to_the_course() {
        let root = empty_folder("course-inner");
        create_place(&root, None, "Calculus 2", true).unwrap();
        create_place(&root, Some("Calculus 2"), "Homework", false).unwrap();
        let wav = save_lecture(&root.join("Calculus 2/Homework"), 100);

        assert_eq!(course_for(&wav), Some(root.join("Calculus 2")));
        assert_eq!(list_lectures(&root)[0].folder.as_deref(), Some("Calculus 2/Homework"));
        assert_eq!(course_for(&save_lecture(&root, 200)), None);
    }

    #[test]
    fn deleting_a_course_moves_everything_up_and_keeps_it() {
        let root = empty_folder("delete-course");
        create_place(&root, None, "Bio", true).unwrap();
        create_place(&root, Some("Bio"), "Labs", false).unwrap();
        save_lecture(&root.join("Bio"), 100);
        save_lecture(&root.join("Bio/Labs"), 200);

        delete_place(&root, "Bio").unwrap();
        assert!(!root.join("Bio").exists());
        assert!(root.join("lecture-100.wav").exists());
        assert!(root.join("lecture-200.wav").exists());
    }

    #[test]
    fn renaming_a_course_keeps_the_order_of_its_folders() {
        let root = empty_folder("rename-course");
        create_place(&root, None, "Bio", true).unwrap();
        create_place(&root, Some("Bio"), "Labs", false).unwrap();
        save_order(&root, Some("Bio/Labs"), vec!["lecture-1.wav".into()]).unwrap();

        assert_eq!(rename_place(&root, "Bio", "Biology").unwrap(), "Biology");
        assert!(is_course(&root.join("Biology")));
        assert_eq!(load_order(&root).get("Biology/Labs"), Some(&vec!["lecture-1.wav".to_string()]));
    }

    #[test]
    fn deleting_a_folder_keeps_its_lectures() {
        let root = empty_folder("delete-folder");
        create_place(&root, None, "Physics", false).unwrap();
        save_lecture(&root.join("Physics"), 100);

        delete_place(&root, "Physics").unwrap();
        assert!(!root.join("Physics").exists());
        assert!(root.join("lecture-100.wav").exists());
        assert!(root.join("lecture-100.json").exists());
    }

    #[test]
    fn folder_names_finder_wouldnt_like_are_refused() {
        assert!(check_folder_name("  ").is_err());
        assert!(check_folder_name("a/b").is_err());
        assert!(check_folder_name(".hidden").is_err());
        assert_eq!(check_folder_name("  Calculus 2 ").unwrap(), "Calculus 2");
    }

    #[test]
    fn deleting_takes_everything_saved_with_the_lecture() {
        let folder = std::env::temp_dir().join("lecture-delete-test");
        let _ = fs::remove_dir_all(&folder);
        fs::create_dir_all(&folder).unwrap();

        let wav = folder.join("lecture-100.wav");
        for name in ["lecture-100.wav", "lecture-100.json", "lecture-100.marks.json", "lecture-100.md", "lecture-200.wav"] {
            fs::write(folder.join(name), "x").unwrap();
        }

        delete_lecture(&wav).unwrap();

        assert!(!wav.exists());
        assert!(!folder.join("lecture-100.json").exists());
        assert!(!folder.join("lecture-100.marks.json").exists());
        assert!(!folder.join("lecture-100.md").exists());
        // a different lecture is left alone
        assert!(folder.join("lecture-200.wav").exists());
    }

    fn line(start_ms: i64, text: &str) -> Segment {
        Segment { start_ms, end_ms: start_ms + 2000, text: text.to_string(), ..Default::default() }
    }

    // a throwaway folder with one lecture in it
    fn folder_with_lecture(name: &str) -> PathBuf {
        let folder = std::env::temp_dir().join(format!("lecture-test-{name}-{}", std::process::id()));
        fs::create_dir_all(&folder).unwrap();
        let wav = folder.join("lecture-1700000000.wav");
        fs::write(&wav, b"").unwrap();

        let transcript = Transcript {
            title: None,
            class_date: None,
            lines: vec![line(0, "Today we talk about Coulomb's law."), line(3000, "Here it is."), line(6000, "F equals k q1 q2 over r squared.")],
            marks: vec![MarkedRange { first_line: 1, last_line: 2, mark_ms: 9000 }],
        };
        fs::write(wav.with_extension("json"), serde_json::to_string(&transcript).unwrap()).unwrap();
        folder
    }

    // a recording cut off mid-class: all its sound, but the header never filled in
    fn cut_off_recording(wav: &Path, seconds: u32) {
        let spec = hound::WavSpec { channels: 1, sample_rate: 16_000, bits_per_sample: 16, sample_format: hound::SampleFormat::Int };
        let mut writer = hound::WavWriter::create(wav, spec).unwrap();
        for i in 0..16_000 * seconds {
            writer.write_sample(((i % 200) as i16 - 100) * 50).unwrap();
        }
        writer.finalize().unwrap();
        // what a quit before finalize leaves: both lengths still zero
        use std::io::{Seek, SeekFrom, Write};
        let mut file = fs::OpenOptions::new().write(true).open(wav).unwrap();
        file.seek(SeekFrom::Start(4)).unwrap();
        file.write_all(&0u32.to_le_bytes()).unwrap();
        file.seek(SeekFrom::Start(40)).unwrap();
        file.write_all(&0u32.to_le_bytes()).unwrap();
    }

    #[test]
    fn a_recording_cut_off_mid_class_comes_back_whole() {
        let folder = std::env::temp_dir().join(format!("lecture-test-leftover-{}", std::process::id()));
        fs::create_dir_all(folder.join("Calculus 2")).unwrap();
        let cut_off = folder.join("Calculus 2").join("lecture-1700000000.wav");
        cut_off_recording(&cut_off, 3);
        assert_eq!(audio_length_ms(&cut_off), Some(0));
        // one being recorded right now is left alone, and so is one with a transcript
        let now = folder.join("lecture-1700000100.wav");
        cut_off_recording(&now, 2);
        let done = folder.join("lecture-1700000200.wav");
        cut_off_recording(&done, 2);
        fs::write(done.with_extension("json"), "{}").unwrap();
        // half an import, and a recording too short to hold anything
        fs::write(folder.join("lecture-1700000300.importing"), "x").unwrap();
        // a WAV that isn't one of Lecture's
        cut_off_recording(&folder.join("test-marks.wav"), 2);

        let leftovers = leftover_recordings(&folder, Some(&now));
        assert_eq!(leftovers.len(), 1);
        assert_eq!(leftovers[0].0, cut_off);
        assert_eq!(leftovers[0].1, 3000);
        assert_eq!(audio_length_ms(&cut_off), Some(3000));
        assert_eq!(audio_length_ms(&now), Some(0));
        assert!(!folder.join("lecture-1700000300.importing").exists());
        assert!(!folder.join("test-marks.json").exists());
        assert_eq!(audio_length_ms(&folder.join("test-marks.wav")), Some(0));
        // fixing it again changes nothing
        repair_wav_header(&cut_off).unwrap();
        assert_eq!(audio_length_ms(&cut_off), Some(3000));
        fs::remove_dir_all(&folder).ok();
    }

    #[test]
    fn a_safe_write_leaves_the_whole_new_file_and_no_part() {
        let folder = std::env::temp_dir().join(format!("lecture-test-write-{}", std::process::id()));
        fs::create_dir_all(&folder).unwrap();
        let file = folder.join(".course.json");
        fs::write(&file, "old").unwrap();
        write_safely(&file, "new").unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), "new");
        assert!(!folder.join(".course.json.part").exists());
        fs::remove_dir_all(&folder).ok();
    }

    #[test]
    fn taken_times_cover_every_folder() {
        let folder = folder_with_lecture("taken");
        fs::create_dir_all(folder.join("Calculus 2")).unwrap();
        fs::write(folder.join("Calculus 2").join("lecture-1700000500.wav"), b"").unwrap();
        let taken = taken_times(&folder);
        assert!(taken.contains(&1_700_000_000));
        assert!(taken.contains(&1_700_000_500));
        fs::remove_dir_all(&folder).ok();
    }

    #[test]
    fn a_class_date_is_what_shows_and_sorts() {
        let folder = folder_with_lecture("class-date");
        // a second lecture recorded later, and the first one's class set back a month
        let later = folder.join("lecture-1700100000.wav");
        fs::write(&later, b"").unwrap();
        fs::copy(folder.join("lecture-1700000000.json"), later.with_extension("json")).unwrap();
        let first = folder.join("lecture-1700000000.wav");
        let mut transcript = load_transcript(&first).unwrap();
        transcript.class_date = Some(1_697_400_000);
        fs::write(first.with_extension("json"), serde_json::to_string(&transcript).unwrap()).unwrap();

        let lectures = list_lectures(&folder);
        assert_eq!(lectures[0].path, later.display().to_string());
        assert_eq!(lectures[1].recorded_at, 1_697_400_000);
        assert!(lectures[1].class_date_set);
        assert!(!lectures[0].class_date_set);
        // the file keeps its own time, since its notes and cards are named after it
        assert_eq!(recorded_at(Path::new(&lectures[1].path)), 1_700_000_000);
        // and an old transcript without one still reads
        assert_eq!(load_transcript(&later).unwrap().class_date, None);
        fs::remove_dir_all(&folder).ok();
    }

    #[test]
    fn lists_lectures_with_their_details() {
        let folder = folder_with_lecture("list");
        let lectures = list_lectures(&folder);
        assert_eq!(lectures.len(), 1);
        assert_eq!(lectures[0].recorded_at, 1_700_000_000);
        assert_eq!(lectures[0].mark_count, 1);
        assert_eq!(lectures[0].preview, "Today we talk about Coulomb's law.");
        fs::remove_dir_all(folder).ok();
    }

    #[test]
    fn hidden_lines_stay_out_of_search_exports_and_the_preview() {
        let folder = empty_folder("hidden");
        let wav = folder.join("lecture-1700000000.wav");
        fs::write(&wav, b"").unwrap();
        let transcript = Transcript {
            title: None,
            class_date: None,
            lines: vec![line(0, "Did you see the game last night?"), line(2000, "Okay, the Maclaurin series.")],
            marks: Vec::new(),
        };
        fs::write(wav.with_extension("json"), serde_json::to_string(&transcript).unwrap()).unwrap();

        set_hidden(&wav, 0, 0, true).unwrap();
        assert!(search(&folder, "game").is_empty());
        assert_eq!(list_lectures(&folder)[0].preview, "Okay, the Maclaurin series.");
        let markdown = fs::read_to_string(export_markdown(&wav, "Test", false).unwrap()).unwrap();
        assert!(!markdown.contains("game") && markdown.contains("Maclaurin"));

        // and it comes back
        set_hidden(&wav, 0, 0, false).unwrap();
        assert_eq!(search(&folder, "game").len(), 1);
        assert!(set_hidden(&wav, 0, 5, true).is_err());
        fs::remove_dir_all(folder).ok();
    }

    #[test]
    fn not_about_the_exam_is_remembered() {
        let folder = empty_folder("not-exam");
        let wav = folder.join("lecture-1700000000.wav");
        fs::write(&wav, b"").unwrap();
        let transcript = Transcript { title: None, class_date: None, lines: vec![line(0, "My roommate has an exam.")], marks: Vec::new() };
        fs::write(wav.with_extension("json"), serde_json::to_string(&transcript).unwrap()).unwrap();
        let export = || fs::read_to_string(export_markdown(&wav, "Test", false).unwrap()).unwrap();
        assert!(export().contains("## About the exam"));

        set_not_exam(&wav, 0, true).unwrap();
        assert!(load_transcript(&wav).unwrap().lines[0].not_exam);
        // still in the transcript, just not in the list
        assert!(!export().contains("## About the exam") && export().contains("roommate"));

        set_not_exam(&wav, 0, false).unwrap();
        assert!(export().contains("## About the exam"));
        assert!(set_not_exam(&wav, 5, true).is_err());
        fs::remove_dir_all(folder).ok();
    }

    #[test]
    fn finds_a_lecture_thats_been_moved() {
        let root = empty_folder("where-is");
        let inside = root.join("Calculus 2/Unit 6");
        fs::create_dir_all(&inside).unwrap();
        let old = root.join("lecture-1700000000.wav");
        fs::write(&old, b"").unwrap();
        assert_eq!(where_is(&root, &old).as_ref(), Some(&old));
        let new = move_lecture(&old, &inside).unwrap();
        assert_eq!(where_is(&root, &old), Some(new.clone()));
        fs::remove_file(new).unwrap();
        assert_eq!(where_is(&root, &old), None);
        fs::remove_dir_all(root).ok();
    }

    #[test]
    fn same_file_compares_what_is_in_them() {
        let folder = empty_folder("same-file");
        let write = |name: &str, last: u8| {
            let mut bytes = vec![7u8; 200_000];
            bytes.push(last);
            fs::write(folder.join(name), bytes).unwrap();
            folder.join(name)
        };
        let (a, b, c) = (write("a", 1), write("b", 1), write("c", 2));
        assert!(same_file(&a, &b));
        assert!(!same_file(&a, &c));
        fs::write(&b, b"short").unwrap();
        assert!(!same_file(&a, &b));
        assert!(!same_file(&a, folder.join("not there")));
        fs::remove_dir_all(folder).ok();
    }

    #[test]
    fn search_ignores_case() {
        let folder = folder_with_lecture("search");
        let hits = search(&folder, "coulomb");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].line_index, 0);
        assert!(search(&folder, "mitochondria").is_empty());
        fs::remove_dir_all(folder).ok();
    }

    #[test]
    fn old_transcripts_without_marks_still_open() {
        let folder = std::env::temp_dir().join(format!("lecture-test-old-{}", std::process::id()));
        fs::create_dir_all(&folder).unwrap();
        let wav = folder.join("lecture-1.wav");
        fs::write(wav.with_extension("json"), r#"[{"start_ms":0,"end_ms":1000,"text":"Hello."}]"#).unwrap();
        let transcript = load_transcript(&wav).unwrap();
        assert_eq!(transcript.lines.len(), 1);
        assert!(transcript.marks.is_empty());
        fs::remove_dir_all(folder).ok();
    }

    #[test]
    fn export_bolds_marked_lines() {
        let folder = folder_with_lecture("export");
        let wav = folder.join("lecture-1700000000.wav");
        let markdown = fs::read_to_string(export_markdown(&wav, "Physics", false).unwrap()).unwrap();
        assert!(markdown.starts_with("# Physics"));
        assert!(markdown.contains("## Your marks\n\n- **[00:03]** Here it is."));
        assert!(markdown.contains("[00:00] Today we talk about Coulomb's law."));
        assert!(markdown.contains("[00:06] **F equals k q1 q2 over r squared.**"));
        fs::remove_dir_all(folder).ok();
    }

    #[test]
    fn folders_move_into_a_course_and_back_out() {
        let root = std::env::temp_dir().join(format!("lecture-move-place-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        create_place(&root, None, "Calculus 2", true).unwrap();
        create_place(&root, None, "Unit 6", false).unwrap();
        fs::write(root.join("Unit 6/lecture-1.wav"), b"").unwrap();
        save_order(&root, Some("Unit 6"), vec!["lecture-1.wav".into()]).unwrap();

        assert_eq!(move_place(&root, "Unit 6", Some("Calculus 2")).unwrap(), "Calculus 2/Unit 6");
        assert!(root.join("Calculus 2/Unit 6/lecture-1.wav").exists());
        assert_eq!(load_order(&root).get("Calculus 2/Unit 6"), Some(&vec!["lecture-1.wav".to_string()]));

        // a course stays at the top, and nothing goes more than three deep
        create_place(&root, None, "Physics", true).unwrap();
        assert!(move_place(&root, "Physics", Some("Calculus 2")).is_err());
        create_place(&root, None, "Old", false).unwrap();
        create_place(&root, Some("Old"), "Inside", false).unwrap();
        assert!(move_place(&root, "Old", Some("Calculus 2/Unit 6")).is_err());
        assert_eq!(move_place(&root, "Old/Inside", Some("Calculus 2/Unit 6")).unwrap(), "Calculus 2/Unit 6/Inside");

        // a name already taken in there
        create_place(&root, None, "Homework", false).unwrap();
        create_place(&root, Some("Calculus 2"), "Homework", false).unwrap();
        assert!(move_place(&root, "Homework", Some("Calculus 2")).is_err());

        // and back out to the top
        assert_eq!(move_place(&root, "Calculus 2/Unit 6", None).unwrap(), "Unit 6");
        assert!(root.join("Unit 6/lecture-1.wav").exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_course_holds_units_and_their_sections() {
        let root = std::env::temp_dir().join(format!("lecture-units-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        create_place(&root, None, "Calculus 2", true).unwrap();
        create_place(&root, None, "Unit 6", false).unwrap();
        create_place(&root, Some("Unit 6"), "6.1", false).unwrap();
        create_place(&root, Some("Unit 6"), "6.2", false).unwrap();
        save_lecture(&root.join("Unit 6/6.1"), 100);
        save_order(&root, Some("Unit 6/6.1"), vec!["lecture-100.wav".into()]).unwrap();

        // the whole unit goes into the course, its sections and their order along with it
        assert_eq!(move_place(&root, "Unit 6", Some("Calculus 2")).unwrap(), "Calculus 2/Unit 6");
        let wav = root.join("Calculus 2/Unit 6/6.1/lecture-100.wav");
        assert!(wav.exists());
        assert_eq!(load_order(&root).get("Calculus 2/Unit 6/6.1"), Some(&vec!["lecture-100.wav".to_string()]));

        // three folders down still belongs to the course
        assert_eq!(course_for(&wav), Some(root.join("Calculus 2")));
        assert_eq!(list_lectures(&root)[0].folder.as_deref(), Some("Calculus 2/Unit 6/6.1"));
        assert_eq!(recordings_in_and_below(&root.join("Calculus 2")), vec![wav.clone()]);

        // a unit with sections can't go into a folder that's already inside a course,
        // and nothing goes into one of its own folders
        create_place(&root, Some("Calculus 2"), "Homework", false).unwrap();
        assert!(move_place(&root, "Calculus 2/Unit 6", Some("Calculus 2/Homework")).is_err());
        assert!(move_place(&root, "Calculus 2/Unit 6", Some("Calculus 2/Unit 6/6.2")).is_err());
        assert!(root.join("Calculus 2/Unit 6/6.1/lecture-100.wav").exists());

        // a section can move to another unit
        create_place(&root, Some("Calculus 2"), "Unit 7", false).unwrap();
        assert_eq!(move_place(&root, "Calculus 2/Unit 6/6.2", Some("Calculus 2/Unit 7")).unwrap(), "Calculus 2/Unit 7/6.2");

        // deleting the unit moves its sections' lectures up into the course, nothing is lost
        delete_place(&root, "Calculus 2/Unit 6").unwrap();
        assert!(!root.join("Calculus 2/Unit 6").exists());
        assert!(root.join("Calculus 2/lecture-100.wav").exists());
        assert!(root.join("Calculus 2/lecture-100.json").exists());
        assert!(!load_order(&root).keys().any(|key| key.starts_with("Calculus 2/Unit 6")));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn folders_nested_deeper_in_finder_dont_send_the_scan_on_forever() {
        let root = std::env::temp_dir().join(format!("lecture-too-deep-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("A/B/C/D/E")).unwrap();
        let paths: Vec<String> = list_places(&root).into_iter().map(|place| place.path).collect();
        assert_eq!(paths, ["A", "A/B", "A/B/C"]);
        assert!(check_place("A/B/C/D").is_err());
        let _ = fs::remove_dir_all(&root);
    }
}
