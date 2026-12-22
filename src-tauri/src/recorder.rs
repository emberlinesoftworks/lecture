use std::fs::File;
use std::io::BufWriter;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::SampleFormat;

use crate::live::PendingAudio;

// whisper works at 16k, so there's no point saving more than that.
// it also makes recordings a third of the size (about 145 MB for 75 minutes)
pub(crate) const SAVE_RATE: u32 = 16_000;

struct Output {
    wav: hound::WavWriter<BufWriter<File>>,
    downsampler: Downsampler,
    // a copy of the audio for transcribing during class
    pending: Option<PendingAudio>,
    // how loud the mic is right now, for the level meter
    level: Arc<AtomicU32>,
    save_rate: u32,
    // when the mic last handed over sound (or silence was written in its place)
    heard_at: Instant,
    // the mic that's open now has handed over sound. a new one is given longer to start
    // (Bluetooth is slow, and macOS might still be asking if Lecture can use the mic)
    awake: bool,
    // took over from another one, so the wait until its first sound goes in as silence
    took_over: bool,
}

type SharedOutput = Arc<Mutex<Option<Output>>>;

// how the mic is doing, for the window. a mic that's unplugged (or a pair of headphones that
// dies) used to end the recording's sound without a word: macOS just stops handing over
// sound, and the level meter froze on its last value, so the "isn't hearing anything" warning
// never came either (Dec 22)
#[derive(Clone, Debug, Default, PartialEq, serde::Serialize)]
pub struct MicState {
    // no mic right now. it keeps looking for one
    pub lost: bool,
    // the one it's recording from
    pub name: String,
    // how many times it had to pick up again, and how long the last gap was
    pub picked_up: u32,
    pub missed_secs: u64,
}

// cpal's Stream can't be sent between threads on macOS, so each recording
// runs on its own thread and we just keep a way to tell it to stop
pub struct Recording {
    stop_sender: mpsc::Sender<()>,
    recording_thread: JoinHandle<Result<PathBuf, String>>,
    started_at: Instant,
    marks: Vec<u64>,
    level: Arc<AtomicU32>,
    mic: Arc<Mutex<MicState>>,
}

impl Recording {
    // pending gets a copy of every sample, so it can be transcribed while recording
    pub fn start(path: PathBuf, pending: PendingAudio) -> Result<Self, String> {
        let (stop_sender, stop_receiver) = mpsc::channel();
        let (ready_sender, ready_receiver) = mpsc::channel();
        let level = Arc::new(AtomicU32::new(0));
        let thread_level = level.clone();
        let mic = Arc::new(Mutex::new(MicState::default()));
        let thread_mic = mic.clone();
        let recording_thread =
            thread::spawn(move || record(path, pending, thread_level, thread_mic, stop_receiver, ready_sender));

        // wait until the mic is actually open before saying we're recording
        match ready_receiver.recv() {
            Ok(Ok(())) => Ok(Self {
                stop_sender,
                recording_thread,
                started_at: Instant::now(),
                marks: Vec::new(),
                level,
                mic,
            }),
            Ok(Err(error)) => {
                let _ = recording_thread.join();
                Err(error)
            }
            Err(_) => Err("recording thread exited early".into()),
        }
    }

    // 0.0 to 1.0, how loud the mic was in the last little bit of audio
    pub fn level(&self) -> f32 {
        f32::from_bits(self.level.load(Ordering::Relaxed))
    }

    pub fn mic(&self) -> MicState {
        self.mic.lock().map(|mic| mic.clone()).unwrap_or_default()
    }

    // saves how far into the recording we are, in milliseconds
    pub fn add_mark(&mut self) -> u64 {
        let mark_ms = self.started_at.elapsed().as_millis() as u64;
        self.marks.push(mark_ms);
        mark_ms
    }

    pub fn stop(self) -> Result<(PathBuf, Vec<u64>), String> {
        let _ = self.stop_sender.send(());
        let path = self
            .recording_thread
            .join()
            .map_err(|_| "recording thread panicked".to_string())??;
        Ok((path, self.marks))
    }
}

fn record(
    path: PathBuf,
    pending: PendingAudio,
    level: Arc<AtomicU32>,
    mic: Arc<Mutex<MicState>>,
    stop_receiver: mpsc::Receiver<()>,
    ready_sender: mpsc::Sender<Result<(), String>>,
) -> Result<PathBuf, String> {
    let output: SharedOutput = Arc::new(Mutex::new(None));
    let broken = Arc::new(AtomicBool::new(false));
    let start = |output: &SharedOutput| -> Result<(cpal::Stream, String), String> {
        let device = microphone()?;
        let config = device.default_input_config().map_err(|e| e.to_string())?;
        start_file(output, &path, pending.clone(), level.clone(), config.sample_rate().0)?;
        open_mic(device, config, output, &broken)
    };
    let (stream, name) = match start(&output) {
        Ok(opened) => opened,
        Err(error) => {
            let _ = ready_sender.send(Err(error.clone()));
            return Err(error);
        }
    };
    if let Ok(mut mic) = mic.lock() {
        mic.name = name;
    }
    let _ = ready_sender.send(Ok(()));

    // keep recording until stop is pressed
    let again = || {
        let device = microphone()?;
        let config = device.default_input_config().map_err(|e| e.to_string())?;
        open_mic(device, config, &output, &broken)
    };
    keep_recording(stream, &output, &broken, &mic, &stop_receiver, Patience::REAL, again);

    // finish the file so the WAV header has the right length
    if let Some(output) = output.lock().map_err(|e| e.to_string())?.take() {
        output.wav.finalize().map_err(|e| e.to_string())?;
    }
    Ok(path)
}

struct Patience {
    // how often it looks
    look: Duration,
    // a working mic hands over sound about a hundred times a second. nothing for this long
    // means it's gone
    quiet: Duration,
    // how long a mic that was just opened gets to start
    waking: Duration,
    // how long between tries for another one
    retry: Duration,
}

impl Patience {
    const REAL: Patience = Patience { look: Duration::from_millis(250), quiet: Duration::from_secs(3), waking: Duration::from_secs(12), retry: Duration::from_secs(1) };
}

// waits for Stop and watches the mic. if it goes away, whichever mic the Mac has now takes over
// (its own, usually), and it keeps looking until there is one. the gap is written as silence,
// so your marks and the transcript's times still line up with the class
fn keep_recording<S>(
    stream: S,
    output: &SharedOutput,
    broken: &AtomicBool,
    mic: &Mutex<MicState>,
    stop_receiver: &mpsc::Receiver<()>,
    patience: Patience,
    mut open: impl FnMut() -> Result<(S, String), String>,
) {
    let mut stream = Some(stream);
    let mut lost_at: Option<Instant> = None;
    let mut tried_at: Option<Instant> = None;
    let mut trying = String::new();
    loop {
        match stop_receiver.recv_timeout(patience.look) {
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            _ => return,
        }
        if stream.is_some() {
            let seen = output.lock().ok().and_then(|output| output.as_ref().map(|output| (output.heard_at, output.awake)));
            let Some((heard_at, awake)) = seen else { return };
            // it only counts as back once there's sound from it
            if let (true, Some(lost)) = (awake, lost_at) {
                lost_at = None;
                eprintln!("[recording] picked up again from {trying}");
                if let Ok(mut mic) = mic.lock() {
                    mic.lost = false;
                    mic.name = trying.clone();
                    mic.picked_up += 1;
                    mic.missed_secs = lost.elapsed().as_secs();
                }
            }
            // counted from when it was opened if it hasn't said anything yet
            let since = if awake { heard_at } else { tried_at.map_or(heard_at, |tried| tried.max(heard_at)) };
            let limit = if awake { patience.quiet } else { patience.waking };
            if !broken.load(Ordering::SeqCst) && since.elapsed() < limit {
                continue;
            }
            eprintln!("[recording] the mic stopped, looking for another one");
            // dropped first, so nothing it still had can land after the silence
            stream = None;
            lost_at.get_or_insert(heard_at);
            // the first try is right away, unless this one was a try that went nowhere
            if awake {
                tried_at = None;
            }
            if let Ok(mut mic) = mic.lock() {
                mic.lost = true;
            }
        }
        if let Ok(mut output) = output.lock() {
            if let Some(output) = output.as_mut() {
                output.fill_with_silence();
                output.awake = false;
                output.took_over = true;
            }
        }
        if tried_at.is_some_and(|tried| tried.elapsed() < patience.retry) {
            continue;
        }
        tried_at = Some(Instant::now());
        broken.store(false, Ordering::SeqCst);
        match open() {
            Ok((opened, name)) => {
                stream = Some(opened);
                trying = name;
            }
            Err(error) => eprintln!("[recording] no mic yet: {error}"),
        }
    }
}

impl Output {
    // silence from the last sound until now
    fn fill_with_silence(&mut self) {
        let samples = (self.heard_at.elapsed().as_secs_f64() * self.save_rate as f64) as usize;
        if samples == 0 {
            return;
        }
        for _ in 0..samples {
            let _ = self.wav.write_sample(0i16);
        }
        // moved on by exactly what was written, so nothing is lost to rounding
        self.heard_at += Duration::from_secs_f64(samples as f64 / self.save_rate as f64);
        self.level.store(0.0f32.to_bits(), Ordering::Relaxed);
        if let Some(pending) = &self.pending {
            if let Ok(mut pending) = pending.lock() {
                pending.extend(std::iter::repeat(0.0f32).take(samples));
            }
        }
    }
}

// the default mic, unless it's headphones: then the Mac's own. AirPods' mic is pointed at
// your mouth, not the professor, and opening it flips them into call mode, which sounds
// worse and has its own volume (a video playing got suddenly loud, Dec 6). any other mic
// you chose, like a USB one, is used as is
fn microphone() -> Result<cpal::Device, String> {
    let host = cpal::default_host();
    let default = host.default_input_device().ok_or("No microphone found")?;
    let default_name = default.name().unwrap_or_default();
    let others: Vec<cpal::Device> = host.input_devices().map(|devices| devices.collect()).unwrap_or_default();
    let names: Vec<String> = others.iter().map(|device| device.name().unwrap_or_default()).collect();
    match macs_own_instead(&default_name, &names) {
        Some(index) => Ok(others.into_iter().nth(index).unwrap_or(default)),
        None => Ok(default),
    }
}

// which of the mics to use instead of the default, if the default is headphones and the Mac
// has its own. by name, so a pair it doesn't know just stays the default, like before
fn macs_own_instead(default_name: &str, names: &[String]) -> Option<usize> {
    let lower = default_name.to_lowercase();
    let headphones = ["airpods", "beats", "buds", "headphone", "headset", "bluetooth", "bose", "wh-1000", "wf-1000", "jabra", "jbl", "skullcandy", "soundcore"];
    if !headphones.iter().any(|word| lower.contains(word)) {
        return None;
    }
    names.iter().position(|name| {
        let name = name.to_lowercase();
        name.contains("macbook") || name.contains("imac") || name.starts_with("built-in")
    })
}

// the recording's file, as mono at 16k (or the mic's own rate if it's somehow lower)
fn start_file(output: &SharedOutput, path: &PathBuf, pending: PendingAudio, level: Arc<AtomicU32>, mic_rate: u32) -> Result<(), String> {
    let save_rate = mic_rate.min(SAVE_RATE);
    let spec = hound::WavSpec {
        channels: 1,
        sample_rate: save_rate,
        bits_per_sample: 16,
        sample_format: hound::SampleFormat::Int,
    };
    let wav = hound::WavWriter::create(path, spec).map_err(|e| e.to_string())?;
    *output.lock().map_err(|e| e.to_string())? = Some(Output {
        wav,
        downsampler: Downsampler::new(mic_rate, save_rate),
        // whisper needs 16k, so a (very unusual) slower mic gets transcribed from the file instead
        pending: (save_rate == SAVE_RATE).then_some(pending),
        level,
        save_rate,
        heard_at: Instant::now(),
        awake: false,
        took_over: false,
    });
    Ok(())
}

// starts a mic into the file that's already open. broken is set if macOS says it went away
fn open_mic(
    device: cpal::Device,
    supported_config: cpal::SupportedStreamConfig,
    output: &SharedOutput,
    broken: &Arc<AtomicBool>,
) -> Result<(cpal::Stream, String), String> {
    let name = device.name().unwrap_or_else(|_| "another microphone".into());
    let sample_format = supported_config.sample_format();
    let config: cpal::StreamConfig = supported_config.into();
    let channels = config.channels as usize;
    let mic_rate = config.sample_rate.0;
    if let Some(output) = output.lock().map_err(|e| e.to_string())?.as_mut() {
        // the file keeps its rate, so a second mic that's slower than it can't be used
        if mic_rate < output.save_rate {
            return Err(format!("{name} is too low quality to carry on with"));
        }
        output.downsampler = Downsampler::new(mic_rate, output.save_rate);
    }

    let stream_writer = output.clone();
    let stopped = broken.clone();
    let on_error = move |error| {
        eprintln!("stream error: {error}");
        if matches!(error, cpal::StreamError::DeviceNotAvailable) {
            stopped.store(true, Ordering::SeqCst);
        }
    };

    // macs usually give f32 samples, but handle i16 just in case
    let stream = match sample_format {
        SampleFormat::F32 => device.build_input_stream(
            &config,
            move |samples: &[f32], _: &_| write_mono(&stream_writer, samples, channels, |sample| sample),
            on_error,
            None,
        ),
        SampleFormat::I16 => device.build_input_stream(
            &config,
            move |samples: &[i16], _: &_| {
                write_mono(&stream_writer, samples, channels, |sample| sample as f32 / 32768.0)
            },
            on_error,
            None,
        ),
        other => return Err(format!("Unsupported sample format: {other:?}")),
    }
    .map_err(|e| e.to_string())?;

    stream.play().map_err(|e| e.to_string())?;
    Ok((stream, name))
}

// average all the channels into one sample, bring it down to 16k, and write it to the file
fn write_mono<T: Copy>(
    output: &SharedOutput,
    samples: &[T],
    channels: usize,
    to_float: impl Fn(T) -> f32,
) {
    let Ok(mut guard) = output.lock() else { return };
    let Some(output) = guard.as_mut() else { return };
    if !output.awake && output.took_over {
        output.fill_with_silence();
    }
    output.awake = true;
    output.heard_at = Instant::now();

    let mut new_samples = Vec::with_capacity(samples.len() / channels);
    for frame in samples.chunks(channels) {
        let average = frame.iter().map(|&sample| to_float(sample)).sum::<f32>() / channels as f32;
        if let Some(sample) = output.downsampler.push(average) {
            let sample = sample.clamp(-1.0, 1.0);
            let _ = output.wav.write_sample((sample * 32767.0) as i16);
            new_samples.push(sample);
        }
    }

    // loudest sample in this bit of audio, for the level meter
    let loudest = new_samples.iter().fold(0.0f32, |loudest, sample| loudest.max(sample.abs()));
    output.level.store(loudest.to_bits(), Ordering::Relaxed);

    // hand the new audio to the live transcriber all at once
    if let Some(pending) = &output.pending {
        if let Ok(mut pending) = pending.lock() {
            pending.extend(new_samples);
        }
    }
}

// averages groups of samples to go from the mic's rate (usually 48k) down to 16k.
// cpal hands us audio in small pieces, so it remembers where it was between them
pub(crate) struct Downsampler {
    step: f64,
    position: f64,
    sum: f32,
    count: u32,
}

impl Downsampler {
    pub(crate) fn new(from_rate: u32, to_rate: u32) -> Self {
        Self {
            step: (from_rate as f64 / to_rate as f64).max(1.0),
            position: 0.0,
            sum: 0.0,
            count: 0,
        }
    }

    // returns a sample every time enough input has come in
    pub(crate) fn push(&mut self, sample: f32) -> Option<f32> {
        self.sum += sample;
        self.count += 1;
        self.position += 1.0;
        if self.position < self.step {
            return None;
        }

        self.position -= self.step;
        let average = self.sum / self.count as f32;
        self.sum = 0.0;
        self.count = 0;
        Some(average)
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn headphones_hand_over_to_the_macs_own_mic() {
        let names = vec!["AirPods Pro".to_string(), "MacBook Air Microphone".to_string()];
        assert_eq!(super::macs_own_instead("AirPods Pro", &names), Some(1));
        assert_eq!(super::macs_own_instead("Galaxy Buds2", &["MacBook Pro Microphone".to_string()]), Some(0));
        // a USB mic you chose stays, and so does the Mac's own
        assert_eq!(super::macs_own_instead("Blue Yeti", &names), None);
        assert_eq!(super::macs_own_instead("MacBook Air Microphone", &names), None);
        // headphones on a Mac with no mic of its own (a Mac mini): nothing better, so they stay
        assert_eq!(super::macs_own_instead("AirPods", &["AirPods".to_string()]), None);
    }

    use super::*;

    fn count_output(from_rate: u32, input_length: usize) -> usize {
        let mut downsampler = Downsampler::new(from_rate, SAVE_RATE);
        (0..input_length).filter_map(|i| downsampler.push((i as f32 * 0.01).sin())).count()
    }

    #[test]
    fn one_second_of_48k_becomes_one_second_of_16k() {
        assert_eq!(count_output(48_000, 48_000), 16_000);
    }

    #[test]
    fn works_for_44_1k_mics_too() {
        let output = count_output(44_100, 44_100);
        assert!((output as i64 - 16_000).abs() <= 1);
    }

    fn a_recording(name: &str) -> (PathBuf, SharedOutput, PendingAudio, Arc<AtomicU32>) {
        let path = std::env::temp_dir().join(format!("lecture-mic-{name}-{}.wav", std::process::id()));
        let output: SharedOutput = Arc::new(Mutex::new(None));
        let pending = PendingAudio::default();
        let level = Arc::new(AtomicU32::new(0));
        start_file(&output, &path, pending.clone(), level.clone(), 48_000).unwrap();
        (path, output, pending, level)
    }

    // a pretend mic: hands over 10 ms of sound at a time until it's dropped or unplugged
    struct FakeMic(Arc<AtomicBool>);
    impl Drop for FakeMic {
        fn drop(&mut self) {
            self.0.store(false, Ordering::SeqCst);
        }
    }
    fn plug_in(output: &SharedOutput, rate: u32) -> FakeMic {
        output.lock().unwrap().as_mut().unwrap().downsampler = Downsampler::new(rate, SAVE_RATE);
        let on = Arc::new(AtomicBool::new(true));
        let (running, output) = (on.clone(), output.clone());
        thread::spawn(move || {
            while running.load(Ordering::SeqCst) {
                write_mono(&output, &vec![0.5f32; rate as usize / 100], 1, |sample| sample);
                thread::sleep(Duration::from_millis(10));
            }
        });
        FakeMic(on)
    }

    #[test]
    fn an_unplugged_mic_hands_over_and_the_times_still_line_up() {
        let (path, output, pending, level) = a_recording("unplugged");
        let first = plug_in(&output, 48_000);
        let unplug = first.0.clone();
        let mic = Mutex::new(MicState { name: "USB mic".into(), ..Default::default() });
        let broken = AtomicBool::new(false);
        let (stop, stopped) = mpsc::channel();
        let started = Instant::now();
        thread::scope(|scope| {
            let (output, broken, mic) = (&output, &broken, &mic);
            scope.spawn(move || {
                let patience = Patience { look: Duration::from_millis(10), quiet: Duration::from_millis(150), waking: Duration::from_secs(1), retry: Duration::from_millis(50) };
                let mut tries = 0;
                keep_recording(first, output, broken, mic, &stopped, patience, || {
                    tries += 1;
                    // nothing plugged in the first few times
                    if tries < 6 { Err("no mic".into()) } else { Ok((plug_in(output, 44_100), "MacBook Air Microphone".into())) }
                });
            });
            thread::sleep(Duration::from_millis(300));
            assert!(!mic.lock().unwrap().lost);
            // it just stops, and nobody says so (what macOS does with the default mic)
            unplug.store(false, Ordering::SeqCst);
            thread::sleep(Duration::from_millis(300));
            assert!(mic.lock().unwrap().lost);
            assert_eq!(f32::from_bits(level.load(Ordering::Relaxed)), 0.0, "the meter doesn't freeze");
            thread::sleep(Duration::from_millis(500));
            let now = mic.lock().unwrap().clone();
            assert_eq!((now.lost, now.name.as_str(), now.picked_up), (false, "MacBook Air Microphone", 1));
            stop.send(()).unwrap();
        });
        // the whole time is in the file, silence where the mic was gone
        let length = started.elapsed().as_secs_f64();
        let output = output.lock().unwrap().take().unwrap();
        output.wav.finalize().unwrap();
        let samples: Vec<i16> = hound::WavReader::open(&path).unwrap().samples().map(|s| s.unwrap()).collect();
        let silent = samples.iter().filter(|s| **s == 0).count() as f64 / SAVE_RATE as f64;
        assert!(silent > 0.25, "{silent}s of silence");
        assert!(samples.last().unwrap().abs() > 1000, "sound again at the end");
        // a pretend mic sleeps a little long, so it's only roughly real time
        let recorded = samples.len() as f64 / SAVE_RATE as f64;
        assert!((recorded - length).abs() < 0.35, "{recorded}s recorded over {length}s");
        assert_eq!(pending.lock().unwrap().len(), samples.len(), "the live transcript gets the same");
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn a_mic_that_never_comes_back_still_keeps_what_was_said() {
        let (path, output, _, _) = a_recording("gone");
        let first = plug_in(&output, 48_000);
        let mic = Mutex::new(MicState::default());
        // macOS said so this time
        let broken = AtomicBool::new(true);
        let (stop, stopped) = mpsc::channel();
        thread::scope(|scope| {
            let (output, broken, mic) = (&output, &broken, &mic);
            scope.spawn(move || {
                let patience = Patience { look: Duration::from_millis(10), quiet: Duration::from_secs(60), waking: Duration::from_secs(60), retry: Duration::from_millis(20) };
                keep_recording(first, output, broken, mic, &stopped, patience, || Err("no mic".into()));
            });
            thread::sleep(Duration::from_millis(200));
            assert!(mic.lock().unwrap().lost);
            // Stop works while it's looking
            stop.send(()).unwrap();
        });
        output.lock().unwrap().take().unwrap().wav.finalize().unwrap();
        assert!(hound::WavReader::open(&path).unwrap().len() > 2000);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn a_16k_mic_is_left_alone() {
        assert_eq!(count_output(16_000, 16_000), 16_000);
    }
}
