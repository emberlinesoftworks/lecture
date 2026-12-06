use std::fs::File;
use std::io::BufWriter;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Instant;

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
}

type SharedOutput = Arc<Mutex<Option<Output>>>;

// cpal's Stream can't be sent between threads on macOS, so each recording
// runs on its own thread and we just keep a way to tell it to stop
pub struct Recording {
    stop_sender: mpsc::Sender<()>,
    recording_thread: JoinHandle<Result<PathBuf, String>>,
    started_at: Instant,
    marks: Vec<u64>,
    level: Arc<AtomicU32>,
}

impl Recording {
    // pending gets a copy of every sample, so it can be transcribed while recording
    pub fn start(path: PathBuf, pending: PendingAudio) -> Result<Self, String> {
        let (stop_sender, stop_receiver) = mpsc::channel();
        let (ready_sender, ready_receiver) = mpsc::channel();
        let level = Arc::new(AtomicU32::new(0));
        let thread_level = level.clone();
        let recording_thread =
            thread::spawn(move || record(path, pending, thread_level, stop_receiver, ready_sender));

        // wait until the mic is actually open before saying we're recording
        match ready_receiver.recv() {
            Ok(Ok(())) => Ok(Self {
                stop_sender,
                recording_thread,
                started_at: Instant::now(),
                marks: Vec::new(),
                level,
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
    stop_receiver: mpsc::Receiver<()>,
    ready_sender: mpsc::Sender<Result<(), String>>,
) -> Result<PathBuf, String> {
    let (stream, output) = match open_mic(&path, pending, level) {
        Ok(opened) => opened,
        Err(error) => {
            let _ = ready_sender.send(Err(error.clone()));
            return Err(error);
        }
    };
    let _ = ready_sender.send(Ok(()));

    // keep recording until stop is pressed
    let _ = stop_receiver.recv();
    drop(stream);

    // finish the file so the WAV header has the right length
    if let Some(output) = output.lock().map_err(|e| e.to_string())?.take() {
        output.wav.finalize().map_err(|e| e.to_string())?;
    }
    Ok(path)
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

fn open_mic(
    path: &PathBuf,
    pending: PendingAudio,
    level: Arc<AtomicU32>,
) -> Result<(cpal::Stream, SharedOutput), String> {
    let device = microphone()?;
    let supported_config = device.default_input_config().map_err(|e| e.to_string())?;
    let sample_format = supported_config.sample_format();
    let config: cpal::StreamConfig = supported_config.into();
    let channels = config.channels as usize;

    // save as mono at 16k (or the mic's own rate if it's somehow lower)
    let mic_rate = config.sample_rate.0;
    let save_rate = mic_rate.min(SAVE_RATE);
    let spec = hound::WavSpec {
        channels: 1,
        sample_rate: save_rate,
        bits_per_sample: 16,
        sample_format: hound::SampleFormat::Int,
    };
    let wav = hound::WavWriter::create(path, spec).map_err(|e| e.to_string())?;
    let output: SharedOutput = Arc::new(Mutex::new(Some(Output {
        wav,
        downsampler: Downsampler::new(mic_rate, save_rate),
        // whisper needs 16k, so a (very unusual) slower mic gets transcribed from the file instead
        pending: (save_rate == SAVE_RATE).then_some(pending),
        level,
    })));

    let stream_writer = output.clone();
    let on_error = |error| eprintln!("stream error: {error}");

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
    Ok((stream, output))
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

    #[test]
    fn a_16k_mic_is_left_alone() {
        assert_eq!(count_output(16_000, 16_000), 16_000);
    }
}
