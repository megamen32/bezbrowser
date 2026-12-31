use std::{env, fs, path::PathBuf, process::Command};

fn main() {
    for path in [
        "../src",
        "../extension",
        "catalog.mjs",
        "../scripts/lib/rust-catalog-policy.mjs",
    ] {
        println!("cargo:rerun-if-changed={path}");
    }
    let output = Command::new("node")
        .arg("catalog.mjs")
        .output()
        .expect("Node is required to build the shared tool catalog");
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    fs::write(
        PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("catalog.json"),
        output.stdout,
    )
    .unwrap();
}
