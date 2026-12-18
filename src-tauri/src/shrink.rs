// Smaller recordings (Settings): classes older than two weeks are kept as AAC, about 25 MB a
// class instead of 144 MB. for speech it sounds the same, and whisper hears it the same.
//
// a lecture keeps its lecture-<time>.wav name either way, so finding, moving and deleting it,
// and everything Pro keeps about it, work just like before. once it's smaller the .wav is an
// empty recording (just the header) and the sound is in lecture-<time>.m4a right next to it.
// whatever plays or reads the sound goes through sound_file
//
// making one smaller never loses anything: the .m4a is made under another name, checked
// (it opens, and it's as long as the class), and only then does the .wav get emptied. if the app
// quits partway, the next try picks up from wherever it stopped

use std::path::{Path, PathBuf};

// how old a class has to be. the last two weeks stay as they were recorded, in case you
// transcribe one again or something's off with it
pub const OLDER_THAN_SECS: u64 = 14 * 24 * 60 * 60;
// AAC at 40 kbps, mono: about 18 MB an hour
const BITS_PER_SECOND: u32 = 40_000;
// how far apart the two lengths can be (AAC pads the very end a little)
const SAME_LENGTH_MS: i64 = 1500;

pub fn smaller_file(wav_path: &Path) -> PathBuf {
    wav_path.with_extension("m4a")
}

// made under this name, so a half-made one is never mistaken for the real thing
fn making_file(wav_path: &Path) -> PathBuf {
    wav_path.with_extension("shrinking.m4a")
}

fn wav_frames(wav_path: &Path) -> Option<(u32, u32)> {
    let reader = hound::WavReader::open(wav_path).ok()?;
    Some((reader.duration(), reader.spec().sample_rate))
}

// an empty .wav with the sound in the .m4a beside it
pub fn is_smaller(wav_path: &Path) -> bool {
    smaller_file(wav_path).is_file() && wav_frames(wav_path).is_some_and(|(frames, _)| frames == 0)
}

// the file with the lecture's sound in it
pub fn sound_file(wav_path: &Path) -> PathBuf {
    if is_smaller(wav_path) {
        smaller_file(wav_path)
    } else {
        wav_path.to_path_buf()
    }
}

// how long the lecture's sound is
pub fn length_ms(wav_path: &Path) -> Option<i64> {
    if is_smaller(wav_path) {
        return crate::importer::sound_length_ms(&smaller_file(wav_path));
    }
    let (frames, rate) = wav_frames(wav_path)?;
    (rate > 0).then(|| frames as i64 * 1000 / rate as i64)
}

// the sound as mono at 16 kHz, from whichever file has it
pub fn samples(wav_path: &Path) -> Result<Vec<f32>, String> {
    crate::importer::all_samples(&sound_file(wav_path))
}

// turns a .wav into AAC. macOS comes with afconvert
pub fn afconvert(wav_path: &Path, into: &Path) -> Result<(), String> {
    let done = std::process::Command::new("/usr/bin/afconvert")
        .args(["-f", "m4af", "-d", "aac", "-b", &BITS_PER_SECOND.to_string()])
        .arg(wav_path)
        .arg(into)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map_err(|e| format!("couldn't make it smaller: {e}"))?;
    if done.success() {
        Ok(())
    } else {
        Err("couldn't make it smaller".into())
    }
}

// makes one lecture smaller with `convert` (afconvert in the app). returns how many bytes it
// saved, 0 if it was already small
pub fn shrink(wav_path: &Path, convert: &dyn Fn(&Path, &Path) -> Result<(), String>) -> Result<u64, String> {
    match make_copy(wav_path, convert)? {
        Some(copy) => swap_in(wav_path, &copy),
        None => Ok(0),
    }
}

// how long the .wav's sound is, if it has any
fn wav_length_ms(wav_path: &Path) -> Option<i64> {
    let (frames, rate) = wav_frames(wav_path)?;
    (frames > 0 && rate > 0).then(|| frames as i64 * 1000 / rate as i64)
}

// it opens, and it's as long as the class
fn fits(copy: &Path, wav_ms: i64) -> bool {
    crate::importer::sound_length_ms(copy).is_some_and(|length| (length - wav_ms).abs() <= SAME_LENGTH_MS) && crate::importer::opens(copy)
}

// step 1, the slow part (a few seconds a class): the smaller copy, made under another name so
// a half-made one is never taken for the real thing. nothing the lecture has changes. None if
// it's already small. one left from last time that checks out is used as it is
pub fn make_copy(wav_path: &Path, convert: &dyn Fn(&Path, &Path) -> Result<(), String>) -> Result<Option<PathBuf>, String> {
    if is_smaller(wav_path) {
        return Ok(None);
    }
    let wav_ms = wav_length_ms(wav_path).ok_or("there's no sound in this recording")?;
    let smaller = smaller_file(wav_path);
    if smaller.is_file() && fits(&smaller, wav_ms) {
        return Ok(Some(smaller));
    }
    let making = making_file(wav_path);
    let _ = std::fs::remove_file(&making);
    if let Err(error) = convert(wav_path, &making) {
        let _ = std::fs::remove_file(&making);
        return Err(error);
    }
    if !fits(&making, wav_ms) {
        let _ = std::fs::remove_file(&making);
        return Err("the smaller copy didn't come out right, so the recording stays as it is".into());
    }
    Ok(Some(making))
}

// step 2, quick: the copy takes the .m4a name and the .wav becomes just its header (written
// next to it and swapped in). the app holds the files lock for this, so a lecture can't be
// moved or deleted halfway. a lecture that moved or went while the copy was made is left alone
pub fn swap_in(wav_path: &Path, copy: &Path) -> Result<u64, String> {
    let Some(wav_ms) = wav_length_ms(wav_path) else {
        if copy != smaller_file(wav_path) {
            let _ = std::fs::remove_file(copy);
        }
        return if is_smaller(wav_path) { Ok(0) } else { Err("the lecture isn't there anymore".into()) };
    };
    if !fits(copy, wav_ms) {
        let _ = std::fs::remove_file(copy);
        return Err("the smaller copy didn't come out right, so the recording stays as it is".into());
    }
    let before = std::fs::metadata(wav_path).map(|meta| meta.len()).unwrap_or(0);
    let smaller = smaller_file(wav_path);
    if copy != smaller {
        std::fs::rename(copy, &smaller).map_err(|e| e.to_string())?;
    }
    let spec = hound::WavReader::open(wav_path).map_err(|e| e.to_string())?.spec();
    let emptying = wav_path.with_extension("emptying");
    hound::WavWriter::create(&emptying, spec).and_then(|writer| writer.finalize()).map_err(|e| e.to_string())?;
    std::fs::rename(&emptying, wav_path).map_err(|e| e.to_string())?;
    let after = std::fs::metadata(&smaller).map(|meta| meta.len()).unwrap_or(0) + 44;
    Ok(before.saturating_sub(after))
}

// copies left half-made when the app quit, or when the lecture moved while one was being made.
// only called when nothing is being made
pub fn clear_half_made(root: &Path) {
    let mut folders = vec![root.to_path_buf()];
    folders.extend(crate::lectures::list_places(root).into_iter().map(|place| root.join(place.path)));
    for folder in folders {
        let Ok(entries) = std::fs::read_dir(&folder) else { continue };
        for path in entries.filter_map(|entry| entry.ok().map(|entry| entry.path())) {
            let name = path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
            if name.starts_with("lecture-") && (name.ends_with(".shrinking.m4a") || name.ends_with(".emptying")) {
                let _ = std::fs::remove_file(&path);
            }
        }
    }
}

// the lectures waiting to be made smaller: transcribed, the class more than two weeks ago,
// and not open in the window (it could be playing). oldest first
pub fn waiting(root: &Path, now: u64, open: Option<&Path>) -> Vec<PathBuf> {
    // by file name, so it's still the open one if it was moved while open
    let open_name = open.and_then(|open| open.file_name());
    let mut found: Vec<(u64, PathBuf)> = crate::lectures::recordings_in_and_below(root)
        .into_iter()
        .filter(|wav| wav.file_name() != open_name || open_name.is_none())
        .filter(|wav| !is_smaller(wav))
        .filter_map(|wav| {
            let transcript = crate::lectures::load_transcript(&wav).ok()?;
            let when = crate::lectures::class_time(&wav, &transcript);
            (now.saturating_sub(when) > OLDER_THAN_SECS).then_some((when, wav))
        })
        .collect();
    found.sort();
    found.into_iter().map(|(_, wav)| wav).collect()
}

// what Settings says: how many are smaller, and about how much room it's saved
#[derive(serde::Serialize, Debug, PartialEq)]
pub struct Status {
    pub on: bool,
    // false where there's no afconvert (not a Mac)
    pub can: bool,
    pub smaller: usize,
    pub waiting: usize,
    pub saved_bytes: u64,
}

pub fn status(root: &Path, on: bool, now: u64, open: Option<&Path>) -> Status {
    let mut smaller = 0;
    let mut saved_bytes = 0;
    for wav in crate::lectures::recordings_in_and_below(root) {
        if !is_smaller(&wav) {
            continue;
        }
        smaller += 1;
        // what the .wav was: 16-bit samples at 16 kHz
        let length = length_ms(&wav).unwrap_or(0).max(0) as u64;
        let size = std::fs::metadata(smaller_file(&wav)).map(|meta| meta.len()).unwrap_or(0);
        saved_bytes += (length * 32).saturating_sub(size);
    }
    Status { on, can: cfg!(target_os = "macos"), smaller, waiting: waiting(root, now, open).len(), saved_bytes }
}

#[cfg(test)]
mod tests {
    use super::*;

    // ffmpeg stands in for afconvert off the Mac. skipped when it isn't installed
    fn ffmpeg(wav: &Path, into: &Path) -> Result<(), String> {
        let done = std::process::Command::new("ffmpeg")
            .args(["-y", "-loglevel", "error", "-i"])
            .arg(wav)
            .args(["-c:a", "aac", "-b:a", "40k", "-f", "mp4"])
            .arg(into)
            .status()
            .map_err(|e| e.to_string())?;
        done.success().then_some(()).ok_or_else(|| "ffmpeg failed".to_string())
    }

    fn have_ffmpeg() -> bool {
        std::process::Command::new("ffmpeg").arg("-version").output().is_ok()
    }

    // a few seconds of something like speech: a tone that gets louder and quieter
    fn record(wav: &Path, seconds: u32) {
        let spec = hound::WavSpec { channels: 1, sample_rate: 16_000, bits_per_sample: 16, sample_format: hound::SampleFormat::Int };
        let mut writer = hound::WavWriter::create(wav, spec).unwrap();
        for i in 0..16_000 * seconds {
            let t = i as f32 / 16_000.0;
            let loud = 0.5 + 0.5 * (t * 2.0).sin();
            writer.write_sample(((t * 220.0 * std::f32::consts::TAU).sin() * loud * 12_000.0) as i16).unwrap();
        }
        writer.finalize().unwrap();
    }

    fn folder(name: &str) -> PathBuf {
        let folder = std::env::temp_dir().join(format!("lecture-shrink-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&folder);
        std::fs::create_dir_all(&folder).unwrap();
        folder
    }

    #[test]
    fn a_lecture_gets_smaller_and_still_sounds_the_same() {
        if !have_ffmpeg() {
            return;
        }
        let folder = folder("shrinks");
        let wav = folder.join("lecture-1700000000.wav");
        record(&wav, 12);
        let full = std::fs::metadata(&wav).unwrap().len();
        let saved = shrink(&wav, &ffmpeg).unwrap();
        assert!(saved > full / 2, "saved {saved} of {full}");
        assert!(is_smaller(&wav));
        assert_eq!(sound_file(&wav), smaller_file(&wav));
        assert!(!making_file(&wav).exists());
        // the .wav is only its header now, and still opens
        assert_eq!(std::fs::metadata(&wav).unwrap().len(), 44);
        let length = length_ms(&wav).unwrap();
        assert!((length - 12_000).abs() <= SAME_LENGTH_MS, "length {length}");
        let sound = samples(&wav).unwrap();
        assert!((sound.len() as i64 - 12 * 16_000).abs() < 16_000, "{} samples", sound.len());
        assert!(sound.iter().any(|sample| sample.abs() > 0.1));
        // Transcribe again hears it from the .m4a
        let heard = crate::transcriber::load_audio(&wav).unwrap();
        assert!((heard.len() as i64 - 12 * 16_000).abs() < 16_000, "{} samples", heard.len());
        // it shows up in the list with its real length, and isn't taken for a leftover
        std::fs::write(wav.with_extension("json"), r#"{"lines":[],"marks":[]}"#).unwrap();
        let listed = crate::lectures::list_lectures(&folder);
        assert!((listed[0].duration_ms - 12_000).abs() <= SAME_LENGTH_MS, "{}", listed[0].duration_ms);
        std::fs::remove_file(wav.with_extension("json")).unwrap();
        assert!(crate::lectures::leftover_recordings(&folder, None).is_empty());
        assert!(wav.exists() && smaller_file(&wav).exists());
        // a second time does nothing
        assert_eq!(shrink(&wav, &ffmpeg).unwrap(), 0);
        let _ = std::fs::remove_dir_all(&folder);
    }

    #[test]
    fn a_bad_copy_leaves_the_recording_alone() {
        let folder = folder("bad");
        let wav = folder.join("lecture-1700000000.wav");
        record(&wav, 3);
        let full = std::fs::read(&wav).unwrap();
        // a converter that writes something that isn't sound
        let broken = |_: &Path, into: &Path| std::fs::write(into, b"not sound").map_err(|e| e.to_string());
        assert!(shrink(&wav, &broken).is_err());
        let failing = |_: &Path, _: &Path| Err::<(), String>("no afconvert".into());
        assert!(shrink(&wav, &failing).is_err());
        assert_eq!(std::fs::read(&wav).unwrap(), full);
        assert!(!smaller_file(&wav).exists());
        assert!(!making_file(&wav).exists());
        assert!(!is_smaller(&wav));
        let _ = std::fs::remove_dir_all(&folder);
    }

    #[test]
    fn picks_up_where_it_stopped() {
        if !have_ffmpeg() {
            return;
        }
        let folder = folder("halfway");
        let wav = folder.join("lecture-1700000000.wav");
        record(&wav, 4);
        // the app quit after the .m4a was made but before the .wav was emptied
        ffmpeg(&wav, &smaller_file(&wav)).unwrap();
        assert!(!is_smaller(&wav));
        assert_eq!(sound_file(&wav), wav);
        let never = |_: &Path, _: &Path| Err::<(), String>("it shouldn't make it again".into());
        assert!(shrink(&wav, &never).unwrap() > 0);
        assert!(is_smaller(&wav));
        let _ = std::fs::remove_dir_all(&folder);
    }

    #[test]
    fn a_lecture_that_moved_while_its_copy_was_made_is_left_alone() {
        if !have_ffmpeg() {
            return;
        }
        let folder = folder("moved");
        let wav = folder.join("lecture-1700000000.wav");
        record(&wav, 3);
        let copy = make_copy(&wav, &ffmpeg).unwrap().unwrap();
        // moved to another folder before the swap
        let elsewhere = folder.join("Unit 1");
        std::fs::create_dir_all(&elsewhere).unwrap();
        std::fs::rename(&wav, elsewhere.join("lecture-1700000000.wav")).unwrap();
        assert!(swap_in(&wav, &copy).is_err());
        assert!(!copy.exists());
        assert!(!wav.exists() && !smaller_file(&wav).exists());
        // and a half-made copy from a quit is cleared
        std::fs::write(making_file(&elsewhere.join("lecture-1700000000.wav")), b"x").unwrap();
        clear_half_made(&folder);
        assert!(!making_file(&elsewhere.join("lecture-1700000000.wav")).exists());
        assert!(elsewhere.join("lecture-1700000000.wav").exists());
        let _ = std::fs::remove_dir_all(&folder);
    }

    #[test]
    fn only_classes_older_than_two_weeks_and_not_the_open_one() {
        let folder = folder("waiting");
        let now = 1_800_000_000;
        let lecture = |stamp: u64| {
            let wav = folder.join(format!("lecture-{stamp}.wav"));
            record(&wav, 1);
            std::fs::write(wav.with_extension("json"), r#"{"lines":[],"marks":[]}"#).unwrap();
            wav
        };
        let old = lecture(now - OLDER_THAN_SECS - 10);
        let older = lecture(now - OLDER_THAN_SECS - 100);
        let _recent = lecture(now - 60);
        let open = lecture(now - OLDER_THAN_SECS - 50);
        // recorded long ago, but the class date you set is this week
        let redated = lecture(now - OLDER_THAN_SECS - 70);
        std::fs::write(redated.with_extension("json"), format!(r#"{{"class_date":{},"lines":[],"marks":[]}}"#, now - 100)).unwrap();
        // no transcript yet
        let untranscribed = folder.join(format!("lecture-{}.wav", now - OLDER_THAN_SECS - 30));
        record(&untranscribed, 1);
        assert_eq!(waiting(&folder, now, Some(&open)), vec![older, old]);
        let _ = std::fs::remove_dir_all(&folder);
    }
}
