use super::*;
use codexly_service::{
    atomic_file, encoding::encode_lower_hex, local_catalog::application_preferences,
};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, io::Write};

const LOCK: &str = "application:global-instructions";

// 已存在的符号链接指向用户确认的真实文件。缺失路径只解析到最近的现存祖先，拒绝悬空链接。
fn canonical(path: &Path) -> io::Result<PathBuf> {
    let mut ancestor = path;
    let mut missing = Vec::new();
    loop {
        match fs::canonicalize(ancestor) {
            Ok(real) => {
                #[cfg(windows)]
                let real = dunce::simplified(&real).to_owned();
                let mut result = real;
                for part in missing.into_iter().rev() {
                    result.push(part);
                }
                return Ok(result);
            }
            Err(e)
                if e.kind() == io::ErrorKind::NotFound
                    && fs::symlink_metadata(ancestor)
                        .is_err_and(|e| e.kind() == io::ErrorKind::NotFound) =>
            {
                missing.push(ancestor.file_name().ok_or(io::ErrorKind::InvalidInput)?);
                ancestor = ancestor.parent().ok_or(io::ErrorKind::InvalidInput)?;
            }
            Err(e) => return Err(e),
        }
    }
}

fn configured(dir: PathBuf, fallback: &str) -> Vec<PathBuf> {
    if !dir.is_absolute() {
        return vec![];
    }
    let config = match records::read_json(&dir, "settings") {
        Ok(v) => v.unwrap_or_default(),
        Err(_) => return vec![],
    };
    let names = match config["context"].get("fileName") {
        None => return vec![dir.join(fallback)],
        Some(Value::Array(a)) if a.len() <= 32 => a.as_slice(),
        Some(v) => std::slice::from_ref(v),
    };
    names
        .iter()
        .map(|v| {
            let name = v.as_str()?;
            (name.ends_with(".md") && !name.contains(['/', '\\', '\r', '\n', '\0']))
                .then(|| dir.join(name))
        })
        .collect::<Option<_>>()
        .unwrap_or_default()
}

fn paths(engine: &str, record: &Value) -> io::Result<Vec<PathBuf>> {
    let var = |key| native::variable(record, key).map(PathBuf::from);
    if let Some(custom) = var("CODEXLY_GLOBAL_INSTRUCTIONS_FILE") {
        return Ok(vec![custom]);
    }
    let home = std::env::home_dir().ok_or(io::ErrorKind::NotFound)?;
    let folder = |key, name: &str| var(key).unwrap_or_else(|| home.join(name));
    Ok(match engine {
        "codex" => {
            let dir = folder("CODEX_HOME", ".codex");
            if !dir.is_absolute() {
                return Ok(vec![]);
            }
            let mut paths = vec![dir.join("AGENTS.md")];
            let extra = dir.join("AGENTS.override.md");
            match fs::symlink_metadata(&extra) {
                Ok(_) => paths.push(extra),
                Err(e) if e.kind() == io::ErrorKind::NotFound => (),
                Err(e) => return Err(e),
            }
            paths
        }
        "claude" => vec![folder("CLAUDE_CONFIG_DIR", ".claude").join("CLAUDE.md")],
        "acp-gemini" => configured(folder("GEMINI_CLI_HOME", "").join(".gemini"), "GEMINI.md"),
        "acp-qwen-code" => configured(folder("QWEN_HOME", ".qwen"), "QWEN.md"),
        "acp-antigravity-acp" => vec![home.join(".gemini/GEMINI.md")],
        "acp-codefree-o" => vec![
            var("OPENCODE_CONFIG_DIR")
                .unwrap_or_else(|| folder("OPENCODE_TEST_HOME", "").join(".codefree-o/.config"))
                .join("AGENTS.md"),
        ],
        "acp-github-copilot-cli" => {
            vec![folder("COPILOT_HOME", ".copilot").join("copilot-instructions.md")]
        }
        _ => vec![],
    })
}

fn revision(path: &Path) -> io::Result<String> {
    let meta = match fs::symlink_metadata(path) {
        Ok(m) if m.is_file() => m,
        Ok(_) => return Err(io::ErrorKind::InvalidInput.into()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(String::new()),
        Err(e) => return Err(e),
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let ns = |s: i64, n: i64| i128::from(s) * 1_000_000_000 + i128::from(n);
        Ok(format!(
            "{}/{}/{}/{}/{}",
            meta.dev(),
            meta.ino(),
            meta.len(),
            ns(meta.mtime(), meta.mtime_nsec()),
            ns(meta.ctime(), meta.ctime_nsec())
        ))
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        Ok(format!(
            "{}/{}/{}",
            meta.creation_time(),
            meta.file_size(),
            meta.last_write_time()
        ))
    }
}

struct Plan {
    targets: Value,
    files: Vec<(PathBuf, String)>,
}

fn plan(dir: &Path, selected: &release::Selected, previous: Value) -> io::Result<Plan> {
    let catalog = list(dir, selected, HashMap::new())?;
    let mut paths_by_agent = BTreeMap::<PathBuf, BTreeSet<String>>::new();
    let mut unsupported = Vec::new();
    for row in catalog["agents"]
        .as_array()
        .ok_or(io::ErrorKind::InvalidData)?
    {
        if row["enabled"] != true || row["installed"] != true {
            continue;
        }
        let engine = row["engine"].as_str().ok_or(io::ErrorKind::InvalidData)?;
        let name = row["name"].as_str().ok_or(io::ErrorKind::InvalidData)?;
        let record = release::active(read(dir, engine)?, selected.get(engine).map(AsRef::as_ref));
        let files = paths(engine, &record)?;
        if files.is_empty() || files.iter().any(|p| !p.is_absolute()) {
            unsupported.push(name);
            continue;
        }
        for path in files {
            paths_by_agent
                .entry(canonical(&path)?)
                .or_default()
                .insert(name.to_owned());
        }
    }
    unsupported.sort();
    let mut files = Vec::new();
    let mut rows = Vec::new();
    for (path, agents) in paths_by_agent {
        let rev = revision(&path)?;
        rows.push(json!({"agents":agents,"path":path.to_str().ok_or(io::ErrorKind::InvalidData)?,"exists":!rev.is_empty(),"revision":rev}));
        files.push((path, rev));
    }
    let version = encode_lower_hex(Sha256::digest(serde_json::to_vec(&(
        &previous,
        &rows,
        &unsupported,
    ))?));
    for row in &mut rows {
        row.as_object_mut()
            .ok_or(io::ErrorKind::InvalidData)?
            .shift_remove("revision");
    }
    Ok(Plan {
        targets: json!({"version":version,"files":rows,"unsupported":unsupported}),
        files,
    })
}

// 逐行定位完整标记，只重建托管区块。BOM、区块外的非 UTF-8 字节和混合换行均按原样保留。
fn updated(original: &[u8], content: &str) -> Option<Vec<u8>> {
    let rules = &application_preferences::contract().ok()?["legacyInstructions"];
    let start = rules["blockStart"].as_str()?;
    let end = rules["blockEnd"].as_str()?;
    let normalized = content.replace("\r\n", "\n").replace('\r', "\n");
    if normalized.lines().any(|line| line == start || line == end) {
        return None;
    }
    let source = original.strip_prefix(b"\xef\xbb\xbf").unwrap_or(original);
    let mut markers = Vec::new();
    let mut offset = 0;
    for line in source.split_inclusive(|b| *b == b'\n') {
        let text = line.strip_suffix(b"\n").unwrap_or(line);
        let text = text.strip_suffix(b"\r").unwrap_or(text);
        if text == start.as_bytes() || text == end.as_bytes() {
            markers.push((offset, offset + line.len(), text == start.as_bytes()));
            if markers.len() > 2 {
                return None;
            }
        }
        offset += line.len();
    }
    let (from, to) = match markers.as_slice() {
        [] => (source.len(), source.len()),
        [(from, _, true), (_, to, false)] => (*from, *to),
        _ => return None,
    };
    let newline = if source[from..]
        .split_inclusive(|b| *b == b'\n')
        .next()
        .or_else(|| source.split_inclusive(|b| *b == b'\n').next())
        .is_some_and(|l| l.ends_with(b"\r\n"))
    {
        "\r\n"
    } else {
        "\n"
    };
    let separator = newline.repeat(2);
    let before = &source[..from];
    let prefix = if markers.is_empty() {
        before
    } else {
        before.strip_suffix(separator.as_bytes()).unwrap_or(before)
    };
    let suffix = &source[to..];
    let mut bytes = original[..original.len() - source.len() + prefix.len()].to_vec();
    if !normalized.trim().is_empty() {
        if (markers.is_empty() && !before.is_empty()) || prefix.len() != before.len() {
            bytes.extend(separator.as_bytes());
        }
        bytes.extend(
            [start, &normalized.replace('\n', newline), end, ""]
                .join(newline)
                .as_bytes(),
        );
    } else if !prefix.is_empty()
        && !suffix.is_empty()
        && !prefix.ends_with(b"\n")
        && !suffix.starts_with(b"\n")
        && !suffix.starts_with(b"\r\n")
    {
        bytes.extend(newline.as_bytes());
    }
    bytes.extend(suffix);
    Some(bytes)
}

struct Change {
    path: PathBuf,
    before: String,
    next: Option<tempfile::NamedTempFile>,
    backup: Option<tempfile::NamedTempFile>,
    written: Option<String>,
}

fn stage(path: &Path, data: &[u8], existing: bool) -> io::Result<tempfile::NamedTempFile> {
    let parent = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.recursive(true).create(parent)?;
    let mut file = atomic_file::create(parent)?;
    file.write_all(data)?;
    if existing {
        let permissions = fs::metadata(path)?.permissions();
        #[cfg(unix)]
        let permissions = {
            use std::os::unix::fs::PermissionsExt;
            fs::Permissions::from_mode(permissions.mode() & 0o777)
        };
        file.as_file().set_permissions(permissions)?;
    }
    file.as_file().sync_all()?;
    Ok(file)
}

impl Change {
    fn prepare((path, before): (PathBuf, String), content: &str) -> io::Result<Self> {
        if canonical(&path)? != path || revision(&path)? != before {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let exists = !before.is_empty();
        let original = if exists { fs::read(&path)? } else { vec![] };
        let bytes = updated(&original, content).ok_or(io::ErrorKind::InvalidData)?;
        let changed = bytes != original;
        let next = changed.then(|| stage(&path, &bytes, exists)).transpose()?;
        let backup = (changed && exists)
            .then(|| stage(&path, &original, true))
            .transpose()?;
        Ok(Self {
            path,
            before,
            next,
            backup,
            written: None,
        })
    }

    fn apply(&mut self) -> io::Result<()> {
        if canonical(&self.path)? != self.path || revision(&self.path)? != self.before {
            return Err(io::ErrorKind::InvalidData.into());
        }
        if let Some(file) = self.next.take() {
            atomic_file::publish(file, &self.path)?;
            self.written = Some(String::new());
            self.written = Some(revision(&self.path)?);
        }
        Ok(())
    }
}

// 偏好提交前若有任一写入失败，按相反顺序还原。文件已被外部修改时保留原始副本，禁止覆盖后续编辑。
struct Pending(Vec<Change>);

impl Drop for Pending {
    fn drop(&mut self) {
        for entry in self.0.iter_mut().rev() {
            let Some(written) = entry.written.take() else {
                continue;
            };
            let path = &entry.path;
            let unchanged = !written.is_empty()
                && canonical(path).is_ok_and(|p| p == *path)
                && revision(path).is_ok_and(|r| r == written);
            if let Some(file) = entry.backup.take() {
                let mut backup = file.into_temp_path();
                backup.disable_cleanup(true);
                if unchanged && backup.persist(path).is_ok() {
                    continue;
                }
            } else if unchanged && fs::remove_file(path).is_ok() {
                continue;
            }
            eprintln!("ACP_INSTRUCTIONS_ROLLBACK_CONFLICT");
        }
    }
}

impl Catalog {
    async fn instruction_plan(&self, host: &Host) -> Option<(Plan, Value)> {
        let prefs = self.application_preferences(host).await?;
        let previous = prefs["globalInstructions"].clone();
        let dir = self.dir.clone();
        let selected = self.selected.clone();
        let plan = spawn_blocking(move || plan(&dir, &selected, previous))
            .await
            .ok()?
            .ok()?;
        Some((plan, prefs))
    }

    pub(crate) async fn instructions(
        &self,
        host: &Host,
        method: &str,
        p: &Value,
        cancel: &CancellationToken,
    ) -> Option<Value> {
        if method == "application.instructions.targets" {
            return Some(self.instruction_plan(host).await?.0.targets);
        }
        let content = p["content"].as_str()?;
        let limit = application_preferences::contract().ok()?["legacyInstructions"]["maxLength"]
            .as_u64()? as usize;
        if p.as_object()?.len() != 2
            || content.encode_utf16().take(limit + 1).count() > limit
            || p["version"].as_str()?.len() != 64
        {
            return None;
        }
        let owner = Self::claim(host, LOCK).await.ok()??;
        let result = async {
            let (plan, prefs) = self.instruction_plan(host).await?;
            if plan.targets["version"] != p["version"] || cancel.is_cancelled() {
                return None;
            }
            let body = content.to_owned();
            let mut pending = spawn_blocking(move || {
                // 即使未发现受支持的文件，也不能把保留标记写入偏好。
                updated(&[], &body)?;
                let mut pending = Pending(
                    plan.files
                        .into_iter()
                        .map(|file| Change::prepare(file, &body))
                        .collect::<io::Result<_>>()
                        .ok()?,
                );
                for change in &mut pending.0 {
                    change.apply().ok()?;
                }
                Some(pending)
            })
            .await
            .ok()??;
            let mut saved = host
                .call(
                    "app.preferences.patch",
                    json!({"baseline":prefs,"changes":{"globalInstructions":content}}),
                )
                .await;
            // 回执丢失不能证明事务没有提交。先复查目录，避免已经保存的偏好和原生文件分离。
            if saved.is_none() {
                saved = host.call("app.preferences.read", json!({})).await;
            }
            let saved = saved.filter(|v| v["globalInstructions"] == content);
            let committed = saved.is_some();
            spawn_blocking(move || {
                if committed {
                    pending.0.clear();
                }
                drop(pending)
            })
            .await
            .ok()?;
            saved
        }
        .await;
        Self::release(host, LOCK, &owner).await.ok()?;
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn managed_block_rejects_incomplete_or_nested_markers_and_preserves_external_bytes() {
        let marker = "<!-- codexly:global-instructions:start -->";
        assert!(updated(marker.as_bytes(), "new").is_none());
        assert!(updated(b"original", &format!("test\r{marker}")).is_none());
        let original = b"\xef\xbb\xbf\xff\r\nnotes";
        let mut added = updated(original, "a\nb").unwrap();
        added.extend(b"suffix");
        let edited = updated(&added, "replacement").unwrap();
        assert_eq!(
            updated(&edited, "  ").unwrap(),
            [original.as_slice(), b"\r\nsuffix"].concat()
        );
    }

    #[test]
    fn external_edit_during_rollback_keeps_original_backup() {
        let tmp = tempfile::tempdir().unwrap();
        let path = canonical(tmp.path()).unwrap().join("AGENTS.md");
        fs::write(&path, "original").unwrap();
        let mut change = Change::prepare((path.clone(), revision(&path).unwrap()), "new").unwrap();
        change.apply().unwrap();
        fs::write(&path, "external").unwrap();
        drop(Pending(vec![change]));
        assert_eq!(fs::read_to_string(&path).unwrap(), "external");
        assert!(
            fs::read_dir(tmp.path())
                .unwrap()
                .any(|f| fs::read_to_string(f.unwrap().path()).unwrap() == "original")
        );
    }
}
