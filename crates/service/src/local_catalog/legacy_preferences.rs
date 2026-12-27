use super::{
    CatalogError, LocalCatalog,
    application_preferences::{contract, encode},
};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use tokio::io::AsyncReadExt;

async fn read_legacy_instructions(path: &Path, max_bytes: u64) -> Result<String, CatalogError> {
    let metadata = match tokio::fs::metadata(path).await {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(String::new()),
        Err(_) => return Err(CatalogError::StateUnavailable),
    };
    if !metadata.is_file() || metadata.len() > max_bytes {
        return Err(CatalogError::StateUnavailable);
    }
    let file = tokio::fs::File::open(path)
        .await
        .map_err(|_| CatalogError::StateUnavailable)?;
    let mut content = String::new();
    // 多读一个字节识别被同时扩写的文件，不能提交截断内容。
    file.take(max_bytes + 1)
        .read_to_string(&mut content)
        .await
        .map_err(|_| CatalogError::StateUnavailable)?;
    if content.len() as u64 > max_bytes {
        return Err(CatalogError::StateUnavailable);
    }
    Ok(content)
}

fn instructions_for_import<'a>(content: &'a str, rules: &Value) -> Result<&'a str, CatalogError> {
    let start = rules["blockStart"]
        .as_str()
        .ok_or(CatalogError::StateUnavailable)?;
    let end = rules["blockEnd"]
        .as_str()
        .ok_or(CatalogError::StateUnavailable)?;
    let source = content.strip_prefix('\u{feff}').unwrap_or(content);
    let mut offset = 0;
    // 与共享 ACP 写入层一致，仅识别独占一行的标记，且只能出现一对。
    let mut markers = source.split_inclusive('\n').filter_map(|line| {
        let line_start = offset;
        offset += line.len();
        let text = line
            .strip_suffix("\r\n")
            .or_else(|| line.strip_suffix('\n'))
            .unwrap_or(line);
        (text == start || text == end).then_some((text, line_start, offset))
    });
    let Some((first, _, body_start)) = markers.next() else {
        return Ok(content);
    };
    let Some((last, body_end, _)) = markers.next() else {
        return Err(CatalogError::StateUnavailable);
    };
    if first != start || last != end || markers.next().is_some() {
        return Err(CatalogError::StateUnavailable);
    }
    let body = &source[body_start..body_end];
    Ok(body
        .strip_suffix("\r\n")
        .or_else(|| body.strip_suffix('\n'))
        .unwrap_or(body))
}

async fn import_legacy_instructions(
    directory: &Path,
    home: &Path,
    get_directory: impl Fn(&str) -> Option<PathBuf>,
) -> Result<(), CatalogError> {
    let catalog = LocalCatalog::at(directory)?;
    let saved = catalog.call("app.preferences.read", json!({})).await?;
    if saved.get("globalInstructions").is_some() {
        return Ok(());
    }
    let rules = &contract()?["legacyInstructions"];
    let max_bytes = rules["maxFileBytes"]
        .as_u64()
        .ok_or(CatalogError::StateUnavailable)?;
    // 与 Web 共用来源顺序。找到首份有效指令后立即提交，无需读取剩余文件。
    for source in rules["sources"]
        .as_array()
        .ok_or(CatalogError::StateUnavailable)?
    {
        let field = |key: &str| source[key].as_str().ok_or(CatalogError::StateUnavailable);
        let folder = get_directory(field("env")?).unwrap_or(home.join(field("directory")?));
        let content = read_legacy_instructions(&folder.join(field("file")?), max_bytes).await?;
        let content = instructions_for_import(&content, rules)?;
        if content.trim().is_empty() {
            continue;
        }
        let baseline = if saved.is_null() {
            catalog.preferences().await?
        } else {
            saved
        };
        catalog
            .call(
                "app.preferences.importInstructions",
                json!({"baseline":baseline,"content":content}),
            )
            .await?;
        return Ok(());
    }
    Ok(())
}

async fn legacy(directory: &Path) -> Result<Option<Value>, CatalogError> {
    let file = match tokio::fs::File::open(directory.join("agent-settings.json")).await {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(None);
        }
        Err(_) => return Err(CatalogError::StateUnavailable),
    };
    // 应用旧文件只读且限量，不能通过迁移解析 / 写入厂商配置；未知字段原样留在旧文件。
    let mut bytes = Vec::new();
    file.take(524289)
        .read_to_end(&mut bytes)
        .await
        .map_err(|_| CatalogError::StateUnavailable)?;
    if bytes.len() > 524288 {
        return Err(CatalogError::StateUnavailable);
    }
    let source: Value =
        serde_json::from_slice(&bytes).map_err(|_| CatalogError::StateUnavailable)?;
    if source["version"] != 1 || !source["global"].is_object() {
        return Err(CatalogError::StateUnavailable);
    }
    let mut preferences = contract()?["defaults"].clone();
    for (key, value) in source["global"]
        .as_object()
        .ok_or(CatalogError::StateUnavailable)?
    {
        if preferences.get(key).is_some() {
            preferences[key] = value.clone();
        }
    }
    // 早期应用把辅助生成模型命名为 commitMessageModel；只处理这个应用字段别名。
    if source["global"].get("defaultModel").is_none()
        && let Some(model) = source["global"].get("commitMessageModel")
    {
        preferences["defaultModel"] = model.clone();
    }
    encode(&preferences, false)?;
    Ok(Some(preferences))
}

impl LocalCatalog {
    /// 数据库首次写入前沿用旧文件的应用字段。损坏时返回错误，防止用默认值覆盖用户原设置。
    pub async fn stored_preferences(&self) -> Result<Option<Value>, CatalogError> {
        let value = self.call("app.preferences.read", Value::Null).await?;
        if value.is_null() {
            legacy(self.path.parent().ok_or(CatalogError::StateUnavailable)?).await
        } else {
            Ok(Some(value))
        }
    }

    pub async fn preferences(&self) -> Result<Value, CatalogError> {
        match self.stored_preferences().await? {
            Some(value) => Ok(value),
            None => Ok(contract()?["defaults"].clone()),
        }
    }

    pub async fn patch_preferences(&self, changes: Value) -> Result<Value, CatalogError> {
        encode(&changes, true)?;
        let baseline = self.preferences().await?;
        self.call(
            "app.preferences.patch",
            json!({"baseline":baseline,"changes":changes}),
        )
        .await
    }
}

pub async fn migrate_global_instructions(
    directory: &Path,
    home: &Path,
) -> Result<(), CatalogError> {
    import_legacy_instructions(directory, home, |key| {
        std::env::var_os(key)
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn application_preferences_startup_should_import_legacy_instructions_once_after_read_error()
     {
        let directory = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let claude = home.path().join(".claude");
        let codex = home.path().join("custom-codex");
        tokio::fs::create_dir_all(&claude).await.unwrap();
        tokio::fs::create_dir_all(&codex).await.unwrap();
        let claude_file = claude.join("CLAUDE.md");
        let codex_file = codex.join("AGENTS.md");
        let body = "Claude 的全局指令\r\n  ";
        tokio::fs::write(&claude_file, body).await.unwrap();
        tokio::fs::write(&codex_file, [0xff]).await.unwrap();
        let migrate = || {
            import_legacy_instructions(directory.path(), home.path(), |key| {
                (key == "CODEX_HOME").then(|| codex.clone())
            })
        };
        assert!(migrate().await.is_err());
        assert!(
            LocalCatalog::at(directory.path())
                .unwrap()
                .preferences()
                .await
                .unwrap()
                .get("globalInstructions")
                .is_none()
        );

        tokio::fs::remove_file(&codex_file).await.unwrap();
        migrate().await.unwrap();
        assert_eq!(
            LocalCatalog::at(directory.path())
                .unwrap()
                .preferences()
                .await
                .unwrap()["globalInstructions"],
            body
        );
        assert_eq!(tokio::fs::read_to_string(&claude_file).await.unwrap(), body);

        LocalCatalog::at(directory.path())
            .unwrap()
            .patch_preferences(json!({"globalInstructions":""}))
            .await
            .unwrap();
        migrate().await.unwrap();
        assert_eq!(
            LocalCatalog::at(directory.path())
                .unwrap()
                .preferences()
                .await
                .unwrap()["globalInstructions"],
            ""
        );
    }

    #[tokio::test]
    async fn application_preferences_startup_should_import_only_the_managed_block() {
        let directory = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let codex = home.path().join(".codex");
        tokio::fs::create_dir_all(&codex).await.unwrap();
        tokio::fs::write(
            codex.join("AGENTS.md"),
            concat!(
                "\u{feff}# 用户指令\r\n\r\n",
                "<!-- codexly:global-instructions:start -->\r\n",
                "Codexly 指令\r\n\r\n",
                "<!-- codexly:global-instructions:end -->\r\n",
                "用户追加的指令",
            ),
        )
        .await
        .unwrap();

        import_legacy_instructions(directory.path(), home.path(), |_| None)
            .await
            .unwrap();
        assert_eq!(
            LocalCatalog::at(directory.path())
                .unwrap()
                .preferences()
                .await
                .unwrap()["globalInstructions"],
            "Codexly 指令\r\n"
        );
    }

    #[tokio::test]
    async fn application_preferences_startup_should_select_codex_before_claude() {
        let directory = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let claude = home.path().join(".claude");
        let codex = home.path().join(".codex");
        tokio::fs::create_dir_all(&claude).await.unwrap();
        tokio::fs::create_dir_all(&codex).await.unwrap();
        tokio::fs::write(claude.join("CLAUDE.md"), [0xff])
            .await
            .unwrap();
        tokio::fs::write(codex.join("AGENTS.md"), "Codex 普通指令")
            .await
            .unwrap();
        let override_file = codex.join("AGENTS.override.md");
        let expected = "Codex 覆盖指令\r\n";
        tokio::fs::write(&override_file, expected).await.unwrap();

        let migrate = || import_legacy_instructions(directory.path(), home.path(), |_| None);
        migrate().await.unwrap();
        tokio::fs::write(override_file, "后续修改").await.unwrap();
        migrate().await.unwrap();
        assert_eq!(
            LocalCatalog::at(directory.path())
                .unwrap()
                .preferences()
                .await
                .unwrap()["globalInstructions"],
            expected
        );
    }
}
