// how much room is left on the Mac, asked before a big download starts. finding out 2.5 GB into
// a 3 GB file that it won't fit was a rotten way to learn it

use std::path::Path;

// left over after a download, so it never fills the Mac to the last byte
const HEADROOM: u64 = 500_000_000;
// a 75 minute class is about 145 MB. under this, a class could run out partway through
const ROOM_FOR_A_CLASS: u64 = 400_000_000;

// what macOS would actually let us use, which counts the space it clears out by itself when
// something needs it (Finder counts it that way too). None if it can't tell
#[cfg(target_os = "macos")]
pub fn free_space(folder: &Path) -> Option<u64> {
    use objc2_foundation::{NSArray, NSNumber, NSString, NSURL, NSURLVolumeAvailableCapacityForImportantUsageKey};

    let url = NSURL::fileURLWithPath(&NSString::from_str(folder.to_str()?));
    let key = unsafe { NSURLVolumeAvailableCapacityForImportantUsageKey };
    let values = url.resourceValuesForKeys_error(&NSArray::from_slice(&[key])).ok()?;
    let free = values.objectForKey(key)?.downcast::<NSNumber>().ok()?.longLongValue();
    // some drives (USB sticks, network folders) just say 0
    (free > 0).then_some(free as u64)
}

#[cfg(not(target_os = "macos"))]
pub fn free_space(_folder: &Path) -> Option<u64> {
    None
}

// before a download: what's still to come, and what it's called. if macOS can't say how much
// is free it goes ahead, and running out is still caught while it downloads
pub fn room_for(folder: &Path, still_to_come: u64, what: &str) -> Result<(), String> {
    enough(free_space(folder), still_to_come, what)
}

fn enough(free: Option<u64>, still_to_come: u64, what: &str) -> Result<(), String> {
    let needed = still_to_come + HEADROOM;
    match free {
        Some(free) if still_to_come > 0 && free < needed => Err(format!(
            "There isn't enough room on your Mac. {what} needs {} free and you have {}. Clear some space and try again.",
            size(needed),
            size(free)
        )),
        _ => Ok(()),
    }
}

// said when class starts, never in the way of recording it
pub fn low_for_class(folder: &Path) -> Option<String> {
    low(free_space(folder))
}

fn low(free: Option<u64>) -> Option<String> {
    let free = free.filter(|free| *free < ROOM_FOR_A_CLASS)?;
    Some(format!("Your Mac is almost full, {} left. Clear some space soon, or the recording could stop early.", size(free)))
}

// counted the way Finder does (1 GB is 1,000,000,000 bytes)
fn size(bytes: u64) -> String {
    if bytes >= 1_000_000_000 {
        format!("{:.1} GB", bytes as f64 / 1e9)
    } else {
        format!("{} MB", bytes / 1_000_000)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_download_needs_room_for_what_is_left_and_a_little_more() {
        let gb = 1_000_000_000;
        assert!(enough(Some(10 * gb), 3 * gb, "It").is_ok());
        assert!(enough(Some(3 * gb), 3 * gb, "It").is_err());
        // most of it is already here
        assert!(enough(Some(gb), 300_000_000, "It").is_ok());
        // can't tell, or nothing left to download
        assert!(enough(None, 3 * gb, "It").is_ok());
        assert!(enough(Some(0), 0, "It").is_ok());
        assert_eq!(
            enough(Some(812_000_000), 1_620_000_000, "The speech model").unwrap_err(),
            "There isn't enough room on your Mac. The speech model needs 2.1 GB free and you have 812 MB. Clear some space and try again."
        );
    }

    #[test]
    fn only_a_nearly_full_mac_gets_the_warning() {
        assert!(low(Some(200_000_000)).unwrap().contains("200 MB left"));
        assert!(low(Some(5_000_000_000)).is_none());
        assert!(low(None).is_none());
    }
}
