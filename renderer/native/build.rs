fn main() {
    println!("cargo:rerun-if-changed=mask.c");
    cc::Build::new().file("mask.c").compile("mask");
}
