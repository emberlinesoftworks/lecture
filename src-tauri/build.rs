use std::path::PathBuf;
use std::process::Command;

fn main() {
    link_clang_runtime();
    tauri_build::build()
}

// whisper's metal code checks the macOS version with @available, which needs
// ___isPlatformVersionAtLeast from clang's own runtime (libclang_rt.osx.a, part of Xcode).
// clang adds that library by itself, but rust links without it, and the release build
// (lto) failed on it (Dec 1). -bundle so it's handed to the final link instead of being
// packed into this crate, where it could clash with rust's own copies of the same helpers
fn link_clang_runtime() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("macos") {
        return;
    }
    let resource_dir = Command::new("xcrun")
        .args(["clang", "--print-resource-dir"])
        .output()
        .ok()
        .filter(|output| output.status.success())
        .map(|output| PathBuf::from(String::from_utf8_lossy(&output.stdout).trim()));
    let Some(darwin) = resource_dir.map(|dir| dir.join("lib/darwin")) else {
        println!("cargo:warning=couldn't find clang's runtime with xcrun. a release build may fail to link");
        return;
    };
    if !darwin.join("libclang_rt.osx.a").exists() {
        println!("cargo:warning=no libclang_rt.osx.a in {}. a release build may fail to link", darwin.display());
        return;
    }
    println!("cargo:rustc-link-search=native={}", darwin.display());
    println!("cargo:rustc-link-lib=static:-bundle=clang_rt.osx");
}
