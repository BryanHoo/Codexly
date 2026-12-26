use std::{env, path::PathBuf};

fn main() {
    println!("cargo::rustc-check-cfg=cfg(local_codefree)");
    for key in [
        "CODEXLY_LOCAL_CODEFREE",
        "CODEXLY_RELEASE_BUILD",
        "CODEXLY_CODEFREE_ARCHIVE",
    ] {
        println!("cargo::rerun-if-env-changed={key}");
    }
    println!("cargo::rerun-if-changed=build.rs");
    // 正式构建只使用目录版本。调试测试与显式本地构建内嵌本轮已打包的归档。
    let local = env::var("CODEXLY_LOCAL_CODEFREE").as_deref() == Ok("1");
    if env::var("CODEXLY_RELEASE_BUILD").as_deref() == Ok("1")
        || (!local && env::var("PROFILE").as_deref() != Ok("debug"))
    {
        return;
    }
    let Some(path) = env::var_os("CODEXLY_CODEFREE_ARCHIVE") else {
        assert!(
            !local,
            "请通过 tools/build-acp-host.mjs 构建本地 CodeFree O"
        );
        return;
    };
    let path = PathBuf::from(path);
    assert!(path.is_absolute() && path.is_file());
    println!("cargo::rerun-if-changed={}", path.display());
    std::fs::copy(
        path,
        PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("codefree-o-acp.tgz"),
    )
    .unwrap();
    println!("cargo::rustc-cfg=local_codefree");
}
