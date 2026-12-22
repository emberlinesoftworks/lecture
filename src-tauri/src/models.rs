// the speech models and the voice detector: which one you're using, and downloading them.
// they live in Application Support/com.emberlinesoftworks.lecture/models

use std::fs::{self, File};
use std::io::{BufReader, Read, Write};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha1::{Digest, Sha1};

use crate::transcriber::VOICE_MODEL_FILE;

// what people pick on the first launch screen
#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Choice {
    // small.en: quick, a little less accurate
    Fast,
    // large-v3-turbo: barely slower, a lot fewer mistakes
    Accurate,
}

pub struct ModelFile {
    pub file_name: &'static str,
    pub url: &'static str,
    // from whisper.cpp's list of models, so a broken or tampered download gets caught
    pub sha1: Option<&'static str>,
}

const FAST: ModelFile = ModelFile {
    file_name: "ggml-small.en.bin",
    url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.en.bin",
    sha1: Some("db8a495a91d927739e50b3fc1cc4c6b8f6c2d022"),
};

const ACCURATE: ModelFile = ModelFile {
    file_name: "ggml-large-v3-turbo.bin",
    url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo.bin",
    sha1: Some("4af2b29d7ec73d781377bfd1758ca957a807e941"),
};

// the voice detector that skips silence (see silence.rs). there's no published
// checksum for it, so it's only checked for being the full size
const VOICE: ModelFile = ModelFile {
    file_name: VOICE_MODEL_FILE,
    url: "https://huggingface.co/ggml-org/whisper-vad/resolve/main/ggml-silero-v5.1.2.bin",
    sha1: None,
};

pub fn model_file(choice: Choice) -> &'static ModelFile {
    match choice {
        Choice::Fast => &FAST,
        Choice::Accurate => &ACCURATE,
    }
}

#[derive(Serialize, Deserialize, Default)]
struct Settings {
    speech_model: Option<Choice>,
    // imports and Transcribe again without the cooling breaks (see cooling.rs). off unless you turn it on
    #[serde(default)]
    full_speed: bool,
    // classes older than two weeks kept as AAC (shrink.rs). off unless you turn it on
    #[serde(default)]
    smaller_recordings: bool,
}

fn settings_path(models_folder: &Path) -> PathBuf {
    models_folder.join("settings.json")
}

fn load_settings(models_folder: &Path) -> Settings {
    fs::read_to_string(settings_path(models_folder))
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

// changes one setting and keeps the rest
fn change_settings(models_folder: &Path, change: impl FnOnce(&mut Settings)) -> Result<(), String> {
    fs::create_dir_all(models_folder).map_err(|e| e.to_string())?;
    let mut settings = load_settings(models_folder);
    change(&mut settings);
    let json = serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())?;
    crate::lectures::write_safely(&settings_path(models_folder), json)
}

pub fn save_choice(models_folder: &Path, choice: Choice) -> Result<(), String> {
    change_settings(models_folder, |settings| settings.speech_model = Some(choice))
}

pub fn save_full_speed(models_folder: &Path, full_speed: bool) -> Result<(), String> {
    change_settings(models_folder, |settings| settings.full_speed = full_speed)
}

pub fn full_speed(models_folder: &Path) -> bool {
    load_settings(models_folder).full_speed
}

pub fn save_smaller_recordings(models_folder: &Path, on: bool) -> Result<(), String> {
    change_settings(models_folder, |settings| settings.smaller_recordings = on)
}

pub fn smaller_recordings(models_folder: &Path) -> bool {
    load_settings(models_folder).smaller_recordings
}

fn is_downloaded(models_folder: &Path, choice: Choice) -> bool {
    models_folder.join(model_file(choice).file_name).exists()
}

// Most accurate is a Pro model
pub fn allowed(choice: Choice, pro: bool) -> bool {
    pro || choice == Choice::Fast
}

// the model to use: whatever was picked, otherwise whichever one is there
// (most accurate first). without Pro it's Fast. None means nothing is downloaded yet.
// a Pro pass can end with only Most accurate on the Mac, and then it stands in until Fast is
// downloaded (the window starts that by itself): a class never goes without a transcript
pub fn current_choice(models_folder: &Path, pro: bool) -> Option<Choice> {
    if let Some(choice) = load_settings(models_folder).speech_model {
        if allowed(choice, pro) && is_downloaded(models_folder, choice) {
            return Some(choice);
        }
    }
    [Choice::Accurate, Choice::Fast]
        .into_iter()
        .find(|&choice| allowed(choice, pro) && is_downloaded(models_folder, choice))
        .or_else(|| standing_in(models_folder, pro).then_some(Choice::Accurate))
}

fn standing_in(models_folder: &Path, pro: bool) -> bool {
    !pro && is_downloaded(models_folder, Choice::Accurate) && !is_downloaded(models_folder, Choice::Fast)
}

#[derive(Serialize)]
pub struct ModelStatus {
    pub current: Option<Choice>,
    pub fast_downloaded: bool,
    pub accurate_downloaded: bool,
    pub full_speed: bool,
    // false means Most accurate shows as Pro and can't be picked
    pub pro: bool,
    // shows "free during the beta" on Most accurate
    pub free_during_beta: bool,
    // Pro ended and Fast isn't here yet, so the window should get it
    pub needs_fast: bool,
}

pub fn status(models_folder: &Path, pro: bool) -> ModelStatus {
    ModelStatus {
        current: current_choice(models_folder, pro),
        fast_downloaded: is_downloaded(models_folder, Choice::Fast),
        accurate_downloaded: is_downloaded(models_folder, Choice::Accurate),
        full_speed: full_speed(models_folder),
        pro,
        free_during_beta: false,
        needs_fast: standing_in(models_folder, pro),
    }
}

// downloads the speech model you picked and the voice detector (if they aren't there yet).
// on_progress gets (bytes so far, total bytes) across both files
pub fn download(models_folder: &Path, choice: Choice, on_progress: impl Fn(u64, u64)) -> Result<(), String> {
    // two at once would write over each other's half of the same file
    let Ok(_only_one) = DOWNLOADING.try_lock() else {
        return Err("It's already downloading. Give it a few minutes.".into());
    };
    download_once(models_folder, choice, on_progress)
}

static DOWNLOADING: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn download_once(models_folder: &Path, choice: Choice, on_progress: impl Fn(u64, u64)) -> Result<(), String> {
    fs::create_dir_all(models_folder).map_err(|e| e.to_string())?;

    let wanted: Vec<&ModelFile> = [model_file(choice), &VOICE]
        .into_iter()
        .filter(|model| !models_folder.join(model.file_name).exists())
        .collect();

    let client = reqwest::blocking::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(CONNECT_SECS))
        // each read waits at most this long, so a stalled connection (campus wifi) fails
        // instead of hanging forever. in the blocking client it's per read, not for the whole
        // file: a slow but steady 1.6 GB is fine (the language model download works the same)
        .timeout(std::time::Duration::from_secs(STALL_SECS))
        .build()
        .map_err(|e| e.to_string())?;

    // ask how big everything is first so there's one progress bar for both files
    let mut sizes = Vec::new();
    for model in &wanted {
        let response = client.head(model.url).send().map_err(|_| no_internet())?;
        // read the header itself, content_length() is always 0 for a HEAD request
        let size = response
            .headers()
            .get(reqwest::header::CONTENT_LENGTH)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse().ok())
            .unwrap_or(0);
        sizes.push(size);
    }
    let total: u64 = sizes.iter().sum();
    // a half finished download only needs room for the rest of it
    let here: u64 = wanted.iter().map(|model| fs::metadata(part_path(models_folder, model)).map_or(0, |meta| meta.len())).sum();
    crate::disk::room_for(models_folder, total.saturating_sub(here), "The speech model")?;

    let mut done_before = 0;
    for (model, size) in wanted.iter().zip(&sizes) {
        download_file(&client, model, models_folder, |bytes| on_progress(done_before + bytes, total))?;
        done_before += size;
    }

    save_choice(models_folder, choice)
}

// connecting gets this long, and so does each wait for more of the file
const CONNECT_SECS: u64 = 20;
const STALL_SECS: u64 = 30;

fn part_path(models_folder: &Path, model: &ModelFile) -> PathBuf {
    models_folder.join(format!("{}.part", model.file_name))
}

fn download_file(
    client: &reqwest::blocking::Client,
    model: &ModelFile,
    models_folder: &Path,
    on_progress: impl Fn(u64),
) -> Result<(), String> {
    let final_path = models_folder.join(model.file_name);
    // download next to it first, so quitting halfway never leaves a broken model behind
    let part_path = part_path(models_folder, model);
    // a dropped connection keeps what's downloaded and the next try carries on from there:
    // starting 1.6 GB over every time the wifi blinks was no good
    fetch(client, model.url, &part_path, &on_progress)?;
    if let Some(expected) = model.sha1 {
        if sha1_of(&part_path)? != expected {
            // a damaged file can't be fixed by carrying on, so the next try starts over
            let _ = fs::remove_file(&part_path);
            return Err("The download came through damaged. Try again.".into());
        }
    }
    fs::rename(&part_path, &final_path).map_err(|e| e.to_string())
}

// the file into part_path, carrying on from what's already there. on_progress gets the bytes
// so far, counting what was there before
fn fetch(client: &reqwest::blocking::Client, url: &str, part_path: &Path, on_progress: &impl Fn(u64)) -> Result<(), String> {
    let had = fs::metadata(part_path).map(|meta| meta.len()).unwrap_or(0);
    let mut request = client.get(url);
    if had > 0 {
        request = request.header(reqwest::header::RANGE, format!("bytes={had}-"));
    }
    let mut response = request.send().map_err(|_| no_internet())?;
    let status = response.status();
    let (mut file, mut downloaded, expected_size) = if had > 0 && status == reqwest::StatusCode::PARTIAL_CONTENT && starts_at(&response, had) {
        let file = fs::OpenOptions::new().append(true).open(part_path).map_err(|e| e.to_string())?;
        (file, had, response.content_length().map(|rest| had + rest))
    } else if had > 0 && status == reqwest::StatusCode::RANGE_NOT_SATISFIABLE {
        // nothing past what's there: it's the whole file (the check after says if it's good)
        on_progress(had);
        return Ok(());
    } else if status.is_success() {
        // from the start: nothing there yet, or the server sent the whole file anyway
        (File::create(part_path).map_err(|e| e.to_string())?, 0, response.content_length())
    } else {
        return Err(format!("The download didn't start (the server said {status}). Try again in a bit."));
    };

    let mut buffer = vec![0; 256 * 1024];
    let mut last_reported = downloaded;
    on_progress(downloaded);
    loop {
        let read = response.read(&mut buffer).map_err(|_| no_internet())?;
        if read == 0 {
            break;
        }
        file.write_all(&buffer[..read]).map_err(|error| {
            if error.kind() == std::io::ErrorKind::StorageFull {
                "Your Mac ran out of space. The speech model needs up to 2 GB free.".to_string()
            } else {
                error.to_string()
            }
        })?;
        downloaded += read as u64;
        // every couple of MB is plenty for the progress bar
        if downloaded - last_reported >= 2 * 1024 * 1024 {
            on_progress(downloaded);
            last_reported = downloaded;
        }
    }
    file.flush().map_err(|e| e.to_string())?;
    drop(file);
    on_progress(downloaded);
    // the connection ended early: what's there is kept for next time
    if expected_size.is_some_and(|expected| downloaded != expected) {
        return Err(no_internet());
    }
    Ok(())
}

// a resumed download has to pick up exactly where the part file ends
fn starts_at(response: &reqwest::blocking::Response, had: u64) -> bool {
    response
        .headers()
        .get(reqwest::header::CONTENT_RANGE)
        .and_then(|range| range.to_str().ok())
        .is_some_and(|range| range.starts_with(&format!("bytes {had}-")))
}

fn no_internet() -> String {
    "Couldn't reach the download. Check your internet and try again (it carries on where it stopped).".into()
}

pub fn sha1_of(path: &Path) -> Result<String, String> {
    let mut reader = BufReader::new(File::open(path).map_err(|e| e.to_string())?);
    let mut hasher = Sha1::new();
    let mut buffer = vec![0; 1024 * 1024];
    loop {
        let read = reader.read(&mut buffer).map_err(|e| e.to_string())?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hasher.finalize().iter().map(|byte| format!("{byte:02x}")).collect())
}

#[cfg(test)]
mod tests {
    use std::io::{BufRead, Write as _};
    use std::net::TcpListener;

    // a tiny stand-in for the model host: serves the file, honors "Range: bytes=N-", and can
    // hang up partway through the first answer like flaky wifi
    fn serve(body: Vec<u8>, cut_first_after: Option<usize>) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = format!("http://{}/model.bin", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            let mut cut = cut_first_after;
            for stream in listener.incoming() {
                let mut stream = stream.unwrap();
                let mut reader = std::io::BufReader::new(stream.try_clone().unwrap());
                let mut from = 0;
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap_or(0) == 0 || line == "\r\n" {
                        break;
                    }
                    if let Some(range) = line.to_lowercase().strip_prefix("range: bytes=") {
                        from = range.trim().trim_end_matches('-').parse().unwrap();
                    }
                }
                if from >= body.len() && from > 0 {
                    let _ = stream.write_all(b"HTTP/1.1 416 Range Not Satisfiable\r\nContent-Length: 0\r\n\r\n");
                    continue;
                }
                let rest = &body[from..];
                let head = if from > 0 {
                    format!("HTTP/1.1 206 Partial Content\r\nContent-Length: {}\r\nContent-Range: bytes {}-{}/{}\r\n\r\n", rest.len(), from, body.len() - 1, body.len())
                } else {
                    format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n", rest.len())
                };
                stream.write_all(head.as_bytes()).unwrap();
                match cut.take() {
                    Some(after) => {
                        let _ = stream.write_all(&rest[..after]);
                    }
                    None => {
                        let _ = stream.write_all(rest);
                    }
                }
            }
        });
        address
    }

    fn client() -> reqwest::blocking::Client {
        reqwest::blocking::Client::builder().connect_timeout(std::time::Duration::from_secs(5)).timeout(std::time::Duration::from_secs(5)).build().unwrap()
    }

    fn part_in(name: &str) -> PathBuf {
        let folder = std::env::temp_dir().join(format!("lecture-model-download-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&folder);
        fs::create_dir_all(&folder).unwrap();
        folder.join("model.bin.part")
    }

    #[test]
    fn a_dropped_download_carries_on_where_it_stopped() {
        let body: Vec<u8> = (0..3_000_000u32).map(|n| (n % 251) as u8).collect();
        let url = serve(body.clone(), Some(1_000_000));
        let part = part_in("resume");
        let first = fetch(&client(), &url, &part, &|_| {});
        assert!(first.err().expect("the first try is cut off").starts_with("Couldn't reach the download"));
        let had = fs::metadata(&part).unwrap().len();
        assert!(had > 0 && had < body.len() as u64, "what was downloaded is kept");
        // the next try asks for the rest and ends with the whole file, progress counting it all
        let progress = std::cell::Cell::new(0);
        fetch(&client(), &url, &part, &|done| progress.set(done)).expect("finishes");
        assert_eq!(fs::read(&part).unwrap(), body);
        assert_eq!(progress.get(), body.len() as u64);
        // a whole file there already: the server has nothing past it, and that's fine
        fetch(&client(), &url, &part, &|_| {}).expect("already whole");
        assert_eq!(fs::read(&part).unwrap(), body);
    }

    #[test]
    fn a_stalled_download_gives_up_instead_of_hanging() {
        // answers, then never sends a byte of the file
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/model.bin", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let mut stream = stream.unwrap();
                let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\n");
                std::thread::sleep(std::time::Duration::from_secs(30));
            }
        });
        let quick = reqwest::blocking::Client::builder().timeout(std::time::Duration::from_secs(1)).build().unwrap();
        let started = std::time::Instant::now();
        let failed = fetch(&quick, &url, &part_in("stall"), &|_| {});
        assert!(failed.is_err());
        assert!(started.elapsed() < std::time::Duration::from_secs(10));
    }

    #[test]
    fn saving_one_setting_keeps_the_other() {
        let folder = std::env::temp_dir().join(format!("lecture-settings-{}", std::process::id()));
        save_full_speed(&folder, true).unwrap();
        save_choice(&folder, Choice::Fast).unwrap();
        assert!(full_speed(&folder));
        save_full_speed(&folder, false).unwrap();
        assert_eq!(load_settings(&folder).speech_model, Some(Choice::Fast));
        std::fs::remove_dir_all(folder).ok();
    }

    use super::*;

    fn empty_folder(name: &str) -> PathBuf {
        let folder = std::env::temp_dir().join(format!("lecture-models-test-{name}"));
        let _ = fs::remove_dir_all(&folder);
        fs::create_dir_all(&folder).unwrap();
        folder
    }

    #[test]
    fn nothing_downloaded_means_first_launch() {
        let folder = empty_folder("nothing");
        assert_eq!(current_choice(&folder, true), None);
    }

    #[test]
    fn uses_whatever_model_is_there() {
        let folder = empty_folder("whatever");
        fs::write(folder.join("ggml-small.en.bin"), "x").unwrap();
        assert_eq!(current_choice(&folder, true), Some(Choice::Fast));
    }

    #[test]
    fn picked_model_wins_when_both_are_there() {
        let folder = empty_folder("picked");
        fs::write(folder.join("ggml-small.en.bin"), "x").unwrap();
        fs::write(folder.join("ggml-large-v3-turbo.bin"), "x").unwrap();
        assert_eq!(current_choice(&folder, true), Some(Choice::Accurate));

        save_choice(&folder, Choice::Fast).unwrap();
        assert_eq!(current_choice(&folder, true), Some(Choice::Fast));
    }

    #[test]
    fn free_version_falls_back_to_fast() {
        let folder = empty_folder("free");
        fs::write(folder.join("ggml-large-v3-turbo.bin"), "x").unwrap();
        save_choice(&folder, Choice::Accurate).unwrap();
        // only Most accurate is there: it stands in until Fast is downloaded, class can't wait
        assert_eq!(current_choice(&folder, false), Some(Choice::Accurate));
        assert!(status(&folder, false).needs_fast);
        assert!(!status(&folder, true).needs_fast);

        fs::write(folder.join("ggml-small.en.bin"), "x").unwrap();
        assert_eq!(current_choice(&folder, false), Some(Choice::Fast));
        assert!(!status(&folder, false).needs_fast);

        // and Pro picks up right where it was
        assert_eq!(current_choice(&folder, true), Some(Choice::Accurate));
    }

    #[test]
    fn checksum_matches_a_known_one() {
        let folder = empty_folder("checksum");
        let path = folder.join("hello.txt");
        fs::write(&path, "hello").unwrap();
        assert_eq!(sha1_of(&path).unwrap(), "aaf4c61ddcc5e8a2dabede0f3b482cd9aea9434d");
    }
}
