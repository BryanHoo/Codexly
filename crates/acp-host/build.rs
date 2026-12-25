use std::{env, path::PathBuf, process::Command};

fn main() {
    println!("cargo::rustc-check-cfg=cfg(local_codefree)");
    println!("cargo::rerun-if-env-changed=CODEXLY_LOCAL_CODEFREE");
    println!("cargo::rerun-if-env-changed=CODEXLY_RELEASE_BUILD");
    println!("cargo::rerun-if-changed=build.rs");
    println!("cargo::rerun-if-env-changed=CODEXLY_CODEFREE_ARCHIVE");
    // 发布前的隔离测试使用即将上传的确切归档。发布二进制不接收测试归档路径。
    if env::var("PROFILE").as_deref() == Ok("debug")
        && let Some(path) = env::var_os("CODEXLY_CODEFREE_ARCHIVE")
    {
        let path = PathBuf::from(path);
        assert!(path.is_absolute() && path.is_file());
        println!("cargo::rerun-if-changed={}", path.display());
        std::fs::copy(
            path,
            PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("codefree-o-acp.tgz"),
        )
        .unwrap();
        println!("cargo::rustc-cfg=local_codefree");
        return;
    }
    if env::var("CODEXLY_LOCAL_CODEFREE").as_deref() != Ok("1")
        || env::var("CODEXLY_RELEASE_BUILD").as_deref() == Ok("1")
    {
        return;
    }

    // 只在显式开发构建中从源码打包。归档归当前 Cargo 构建所有，不读取工作区缓存。
    for input in [
        "packages/codefree-o-acp/src",
        "packages/codefree-o-acp/package.json",
        "packages/codefree-o-acp/tsup.config.ts",
        "packages/protocol/src",
        "pnpm-workspace.yaml",
        "pnpm-lock.yaml",
    ] {
        println!("cargo::rerun-if-changed=../../{input}");
    }
    let archive = PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("codefree-o-acp.tgz");
    let status = Command::new(if cfg!(windows) { "pnpm.cmd" } else { "pnpm" })
        .current_dir("../..")
        .args(["--filter", "@bryanhu/codefree-o-acp", "pack", "--out"])
        .arg(&archive)
        .status()
        .expect("无法运行 pnpm");
    assert!(
        status.success() && archive.is_file(),
        "CodeFree O ACP 打包失败"
    );
    println!("cargo::rustc-cfg=local_codefree");
}
