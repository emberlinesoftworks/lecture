// keeps transcription from heating up the mac during a long class.
// the macbook air has no fan, so if we push it the whole thing gets warm and slows down anyway

use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::Duration;

#[derive(Debug, PartialEq)]
pub enum Heat {
    Normal,
    // macos calls this "fair": a little warm. class ignores it, files take short breaks
    Fair,
    // macos calls this "serious": time to back off
    Warm,
    // macos calls this "critical": stop until it cools down
    Hot,
}

#[cfg(target_os = "macos")]
unsafe extern "C" {
    // from <notify.h>
    fn notify_register_check(name: *const std::ffi::c_char, token: *mut i32) -> u32;
    fn notify_get_state(token: i32, state: *mut u64) -> u32;
}

// the number macos keeps for how hot it is, the one `notifyutil -g` shows. 0 is fine, 1 a little
// warm, 2 warm, 3 and up hot. NSProcessInfo's thermalState comes from the same place, but it's
// kept up to date by notifications, and a thread that's busy or a helper without a run loop may
// never get them (Dec 23: 2 here while flashcards ran on like it was cool)
#[cfg(target_os = "macos")]
fn pressure() -> Option<u64> {
    static TOKEN: std::sync::OnceLock<Option<i32>> = std::sync::OnceLock::new();
    let token = (*TOKEN.get_or_init(|| {
        let mut token = 0;
        let failed = unsafe { notify_register_check(c"com.apple.system.thermalpressurelevel".as_ptr(), &mut token) };
        (failed == 0).then_some(token)
    }))?;
    let mut state = 0;
    let failed = unsafe { notify_get_state(token, &mut state) };
    (failed == 0).then_some(state)
}

// asks macos how warm it's running
#[cfg(target_os = "macos")]
pub fn current_heat() -> Heat {
    use objc2_foundation::{NSProcessInfo, NSProcessInfoThermalState};

    match pressure() {
        Some(0) => return Heat::Normal,
        Some(1) => return Heat::Fair,
        Some(2) => return Heat::Warm,
        Some(_) => return Heat::Hot,
        // couldn't ask, so the other way
        None => {}
    }
    match NSProcessInfo::processInfo().thermalState() {
        NSProcessInfoThermalState::Fair => Heat::Fair,
        NSProcessInfoThermalState::Serious => Heat::Warm,
        NSProcessInfoThermalState::Critical => Heat::Hot,
        _ => Heat::Normal,
    }
}

#[cfg(not(target_os = "macos"))]
pub fn current_heat() -> Heat {
    Heat::Normal
}

// QoS classes from <sys/qos.h>
#[cfg(target_os = "macos")]
const QOS_CLASS_USER_INITIATED: u32 = 0x19;
#[cfg(target_os = "macos")]
const QOS_CLASS_UTILITY: u32 = 0x11;

#[cfg(target_os = "macos")]
unsafe extern "C" {
    fn pthread_set_qos_class_self_np(qos_class: u32, relative_priority: i32) -> i32;
}

// during class: "utility" is what macos uses for background work, so this mostly
// runs on the efficiency cores and never fights with whatever you're doing.
// whisper's own threads are started from this one, so they get it too
pub fn run_in_background() {
    #[cfg(target_os = "macos")]
    unsafe {
        pthread_set_qos_class_self_np(QOS_CLASS_UTILITY, 0);
    }
}

// after you press stop you're waiting on it, so let it use the fast cores
pub fn hurry_up() {
    #[cfg(target_os = "macos")]
    unsafe {
        pthread_set_qos_class_self_np(QOS_CLASS_USER_INITIATED, 0);
    }
}

// waits, but stops early if the recording ends so you're never left waiting on a break
pub fn rest(length: Duration, finished: &AtomicBool) {
    rest_unless(length, &|| finished.load(Ordering::SeqCst));
}

// waits, checking every quarter second whether it can stop early
pub fn rest_unless(length: Duration, skip: &dyn Fn() -> bool) {
    let step = Duration::from_millis(250);
    let mut waited = Duration::ZERO;
    while waited < length && !skip() {
        thread::sleep(step);
        waited += step;
    }
}

// how long a whole file runs before it looks at the heat again
const WORK_FOR: Duration = Duration::from_secs(4);

// for a whole file (an import, Transcribe again): whisper goes through it in one pass, which
// gives the best punctuation. it stops to ask whether to give up after every bit of work, and
// waiting right there pauses it with the GPU idle. so it gets lots of short breaks, not minutes
// at full tilt and then a long one: a mac without a fan never gets the time to heat all the way up.
// (splitting the file into minute-long pieces instead cost punctuation: tested Nov 25 on 6.1)
pub struct Pacer {
    last: std::sync::Mutex<std::time::Instant>,
    // whether the window was told it's pausing
    told: AtomicBool,
}

impl Pacer {
    pub fn new() -> Self {
        Self { last: std::sync::Mutex::new(std::time::Instant::now()), told: AtomicBool::new(false) }
    }

    // call as often as you like, it only does something every few seconds. a break ends early
    // once skip says so (Cancel shouldn't wait one out, and neither should turning on full speed).
    // on_resting(true) once when it gets warm and (false) once it's better, not for every break,
    // so the words in the window hold still
    pub fn breathe(&self, skip: &dyn Fn() -> bool, on_resting: &dyn Fn(bool)) {
        self.breathe_at(&current_heat, skip, on_resting);
    }

    fn breathe_at(&self, heat: &dyn Fn() -> Heat, skip: &dyn Fn() -> bool, on_resting: &dyn Fn(bool)) {
        let worked = self.last.lock().unwrap().elapsed();
        if worked < WORK_FOR {
            return;
        }
        let now = heat();
        let warm = matches!(now, Heat::Warm | Heat::Hot) && !skip();
        if self.told.swap(warm, Ordering::SeqCst) != warm {
            on_resting(warm);
        }
        rest_unless(pause_for(&now, worked), skip);
        while heat() == Heat::Hot && !skip() {
            rest_unless(Duration::from_secs(10), skip);
        }
        *self.last.lock().unwrap() = std::time::Instant::now();
    }
}

impl Default for Pacer {
    fn default() -> Self {
        Self::new()
    }
}

// how long to stop after `worked` of transcribing: nothing while cool, as long again once it's
// a little warm (about half speed), and twice as long when it's warm
fn pause_for(heat: &Heat, worked: Duration) -> Duration {
    match heat {
        Heat::Normal => Duration::ZERO,
        Heat::Fair => worked,
        Heat::Warm => worked * 2,
        Heat::Hot => Duration::from_secs(10),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    #[test]
    fn files_slow_down_as_the_mac_warms_up() {
        let worked = Duration::from_secs(4);
        assert_eq!(pause_for(&Heat::Normal, worked), Duration::ZERO);
        assert_eq!(pause_for(&Heat::Fair, worked), worked);
        assert_eq!(pause_for(&Heat::Warm, worked), Duration::from_secs(8));
    }

    // a pacer that's been working for a while
    fn worked_for(length: Duration) -> Pacer {
        let pacer = Pacer::new();
        *pacer.last.lock().unwrap() = Instant::now() - length;
        pacer
    }

    #[test]
    fn it_only_stops_every_few_seconds() {
        let pacer = Pacer::new();
        let looked = AtomicBool::new(false);
        pacer.breathe_at(
            &|| {
                looked.store(true, Ordering::SeqCst);
                Heat::Warm
            },
            &|| false,
            &|_| panic!("nothing to say yet"),
        );
        assert!(!looked.load(Ordering::SeqCst));
    }

    #[test]
    fn a_warm_file_rests_and_starts_counting_again() {
        let pacer = worked_for(WORK_FOR);
        let started = Instant::now();
        pacer.breathe_at(&|| Heat::Fair, &|| false, &|_| panic!("a little warm isn't worth a message"));
        assert!(started.elapsed() >= WORK_FOR);
        assert!(pacer.last.lock().unwrap().elapsed() < Duration::from_secs(1));
    }

    #[test]
    fn it_says_so_once_not_for_every_break() {
        let pacer = Pacer::new();
        let said = std::sync::Mutex::new(Vec::new());
        // skip is asked once for the message and then to end the break right away
        for heat in [Heat::Warm, Heat::Warm, Heat::Fair, Heat::Normal, Heat::Warm] {
            *pacer.last.lock().unwrap() = Instant::now() - WORK_FOR;
            let asked = AtomicBool::new(false);
            let now = || match heat {
                Heat::Warm => Heat::Warm,
                Heat::Fair => Heat::Fair,
                _ => Heat::Normal,
            };
            let skip = || asked.swap(true, Ordering::SeqCst);
            pacer.breathe_at(&now, &skip, &|resting| said.lock().unwrap().push(resting));
        }
        assert_eq!(*said.lock().unwrap(), [true, false, true]);
    }

    #[test]
    fn cancel_ends_a_hot_wait() {
        let pacer = worked_for(WORK_FOR);
        let started = Instant::now();
        pacer.breathe_at(&|| Heat::Hot, &|| true, &|_| {});
        assert!(started.elapsed() < Duration::from_secs(1));
    }

    #[test]
    fn rest_ends_right_away_once_the_recording_stops() {
        let finished = AtomicBool::new(true);
        let started = Instant::now();
        rest(Duration::from_secs(20), &finished);
        assert!(started.elapsed() < Duration::from_secs(1));
    }

    #[test]
    fn a_break_ends_once_it_can_skip() {
        let skip = AtomicBool::new(false);
        let started = Instant::now();
        std::thread::scope(|scope| {
            scope.spawn(|| {
                std::thread::sleep(Duration::from_millis(300));
                skip.store(true, Ordering::SeqCst);
            });
            rest_unless(Duration::from_secs(20), &|| skip.load(Ordering::SeqCst));
        });
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn rest_waits_while_still_recording() {
        let finished = AtomicBool::new(false);
        let started = Instant::now();
        rest(Duration::from_millis(500), &finished);
        assert!(started.elapsed() >= Duration::from_millis(500));
    }
}
