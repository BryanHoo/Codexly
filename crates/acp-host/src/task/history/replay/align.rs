use super::*;
use std::{
    collections::HashMap,
    io::{BufRead, BufReader},
};

pub(super) fn body(entry: &Value) -> &Value {
    if entry["version"] == 2 {
        &entry["turn"]
    } else {
        entry
    }
}

const WINDOW: usize = 8;

fn derived(item: &Value) -> bool {
    item["type"] == "file_change"
        && item["id"]
            .as_str()
            .is_some_and(|id| id.starts_with("acp:tool:") && id.ends_with(":files"))
}

pub(super) fn local_item(item: &Value) -> bool {
    item["type"] == "compaction"
        || item["id"]
            .as_str()
            .is_some_and(|id| id.starts_with("acp:child:") || id.starts_with("acp:delegation:"))
        || derived(item)
}

pub(in crate::task::history) fn fingerprint(entry: &Value) -> Option<String> {
    if entry["version"] == 2 {
        return Some(entry["replayFingerprint"].as_str()?.to_owned());
    }
    // 旧裸回合未记录指纹，按 TS 的投影去掉本地 ID、派生文件卡片和子代理条目。
    projected_fingerprint(entry["items"].as_array()?.iter())
}

fn projected_fingerprint<'a>(entries: impl Iterator<Item = &'a Value>) -> Option<String> {
    let mut items = Vec::new();
    for item in entries {
        item["id"].as_str()?;
        if local_item(item) {
            continue;
        }
        if item["type"] == "message" {
            items.push(json!({"type":"message","role":item["role"].as_str()?,"text":item["text"].as_str()?}));
        } else {
            let mut copy = item.clone();
            copy.as_object_mut()?.shift_remove("id");
            items.push(copy);
        }
    }
    digest::digest(&Value::Array(items))
}

// Codex 实时按调用开始顺序插入工具，回放可能按完成顺序返回。只在原指纹不符时
// 用调用 ID 逐个核对完整工具，其他正文仍须按序一致，不能靠相同的提问认领回合。
fn codex_equivalent(local: &Value, native: &Value) -> Option<()> {
    fn same_except(a: &Value, b: &Value, key: &str) -> Option<()> {
        let (a, b) = (a.as_object()?, b.as_object()?);
        (a.len() == b.len() && a.iter().all(|(k, v)| k == key || b.get(k) == Some(v))).then_some(())
    }

    let mut old = local["items"].as_array()?.iter().filter(|v| !local_item(v));
    let mut next = native["items"]
        .as_array()?
        .iter()
        .filter(|v| !local_item(v));
    // 首条用户消息的实时 ID 由宿主生成，原生回执只在回放时可用。
    let user = old.next()?;
    if user["type"] != "message" || user["role"] != "user" {
        return None;
    }
    same_except(user, next.next()?, "id")?;

    let mut tools = HashMap::new();
    for (i, item) in old.clone().enumerate().filter(|(_, v)| v["type"] == "tool") {
        if tools.insert(item["id"].as_str()?, (i, item)).is_some() {
            return None;
        }
    }
    let mut messages = old.filter(|v| v["type"] != "tool");
    let mut differs = false;
    for (i, item) in next.enumerate() {
        if item["type"] == "tool" {
            let (pos, before) = tools.remove(item["id"].as_str()?)?;
            if before != item {
                return None;
            }
            differs |= pos != i;
            continue;
        }
        let before = messages.next()?;
        if before != item {
            // 流式摘要有时带段落分隔符。保留原文，只在比较时忽略开头的换行。
            if before["type"] != "reasoning"
                || before["summary"].as_str()?.trim_start_matches('\n')
                    != item["summary"].as_str()?.trim_start_matches('\n')
            {
                return None;
            }
            same_except(before, item, "summary")?;
            differs = true;
        }
    }
    (differs && tools.is_empty() && messages.next().is_none()).then_some(())
}

// Claude 实时授权产生的 Agent 工具只存在于本地。回放必须同时确认原有子会话和
// 父调用，且排除这些工具后主对话指纹完全一致，才能保留本地回执并补齐子会话。
fn matches_delegation(local: &Value, native: &Value, fp: &str) -> bool {
    fn child_key(item: &Value) -> Option<(&str, &str)> {
        if item["type"] != "acp_subagent" {
            return None;
        }
        Some((
            item["parentSessionId"].as_str()?,
            item["sessionId"].as_str()?,
        ))
    }
    let (Some(old), Some(next)) = (local["items"].as_array(), native["items"].as_array()) else {
        return false;
    };
    let mut children: HashMap<_, _> = next
        .iter()
        .filter_map(|item| Some((child_key(item)?, item["parentToolCallId"].as_str()?)))
        .collect();
    if children.is_empty() {
        return false;
    }
    let mut calls = std::collections::HashSet::new();
    for item in old {
        // 裸正文无法验证媒体占位符或续文，含附件时保留原来的严格匹配。
        if item.get("attachments").is_some() && !local_item(item) {
            return false;
        }
        if let Some(call) = child_key(item).and_then(|key| children.remove(&key)) {
            if item.get("parentToolCallId").is_some_and(|old| old != call) {
                return false;
            }
            calls.insert(call);
        }
    }
    let receipt = |item: &Value| {
        item["type"] == "tool"
            && item["status"] == "completed"
            && item["input"]["subagent_type"].is_string()
            && item["id"]
                .as_str()
                .and_then(|id| id.strip_prefix("acp:tool:"))
                .is_some_and(|id| calls.contains(id))
    };
    old.iter().any(receipt)
        && projected_fingerprint(old.iter().filter(|v| !receipt(v))).as_deref() == Some(fp)
}

struct Candidate {
    entry: Value,
    fingerprint: String,
}

// 正常按序时只读一条，错位时最多前看八条。匹配后仅移走命中的回合，漏行必须阻止发布。
pub(super) struct Previous {
    dir: PathBuf,
    provider: String,
    aligned: bool,
    after_rewind: bool,
    file: io::Take<BufReader<File>>,
    inherited: u64,
    candidates: VecDeque<Candidate>,
    background: Option<Value>,
}

impl Previous {
    pub(super) fn open(dir: &Path, head: &Value, provider: String) -> Option<Self> {
        let (generation, end) = pointer(head)?;
        let path = dir.join(format!("{generation}.jsonl"));
        if !fs::symlink_metadata(&path).ok()?.is_file() {
            return None;
        }
        let file = File::open(path).ok()?;
        // 旧代游标只能按文件长度校验，不能将未提交的尾部字节暴露为可翻页内容。
        if file.metadata().ok()?.len() != end {
            return None;
        }
        Some(Self {
            dir: dir.to_owned(),
            provider,
            aligned: true,
            after_rewind: false,
            file: BufReader::new(file).take(end),
            inherited: head["forkPrefix"].as_u64().unwrap_or(0),
            candidates: VecDeque::new(),
            background: None,
        })
    }

    fn fill(&mut self, out: &mut Staged, limit: usize) -> Option<()> {
        loop {
            // 后台回合是顺序边界，不能让前台重排跨过它。
            if self.candidates.is_empty()
                && let Some(entry) = self.background.take()
            {
                out.append(&entry)?;
            }
            if self.candidates.len() >= limit || self.background.is_some() {
                break;
            }
            let mut line = Vec::new();
            let n = (&mut self.file)
                .take(PAGE as u64)
                .read_until(b'\n', &mut line)
                .ok()?;
            if n == 0 {
                return (self.inherited == 0 && self.file.limit() == 0).then_some(());
            }
            if line.pop() != Some(b'\n') {
                return None;
            }
            let entry: Value = serde_json::from_slice(&line).ok()?;
            if entry["version"] == 2 && !entry["replayFingerprint"].as_str().is_some_and(hex) {
                return None;
            }
            let turn = body(&entry);
            turn["id"].as_str()?;
            turn["items"].as_array()?;
            // 分支继承段、应用后台回合没有对应的原生 prompt。
            if self.inherited > 0 {
                self.inherited -= 1;
                out.append(&entry)?;
            } else if turn["acpBackground"] == true
                && turn["id"] != PREFIX_ID
                && out.repair.is_none()
            {
                self.background = Some(entry);
            } else {
                // 旧格式需要重算指纹。每条只计算一次，避免原生前缀很长时反复序列化整个窗口。
                self.candidates.push_back(Candidate {
                    fingerprint: if out.repair.is_some() {
                        String::new()
                    } else {
                        fingerprint(&entry)?
                    },
                    entry,
                });
            }
        }
        Some(())
    }

    pub(super) fn steering(
        &mut self,
        out: &mut Staged,
        first: &str,
        incoming: &str,
        index: usize,
    ) -> Option<Option<&Value>> {
        self.fill(out, 1)?;
        if !self
            .candidates
            .front()
            .is_some_and(|v| v.entry["acpMessageId"] == first)
        {
            self.fill(out, WINDOW)?;
        }
        let Some(position) = self
            .candidates
            .iter()
            .position(|v| v.entry["acpMessageId"] == first)
        else {
            return Some(None);
        };
        let messages = body(&self.candidates[position].entry)["items"].as_array()?;
        let Some((offset, _)) = messages
            .iter()
            .enumerate()
            .filter(|(_, v)| v["type"] == "message" && v["role"] == "user")
            .nth(index + 1)
        else {
            return Some(None);
        };
        // 同文的独立发送优先，不能用正文相似性覆盖其原生回执。
        self.fill(out, WINDOW)?;
        if self
            .candidates
            .iter()
            .any(|v| v.entry["acpMessageId"] == incoming)
        {
            return Some(None);
        }
        Some(Some(
            &body(&self.candidates[position].entry)["items"][offset],
        ))
    }

    fn locate(&self, incoming: &Value, fp: &str) -> Option<Option<usize>> {
        let id = incoming["acpMessageId"].as_str();
        let entries = self.candidates.iter();
        if let Some(id) = id
            && let Some(index) = entries.clone().position(|v| v.entry["acpMessageId"] == id)
        {
            return Some(Some(index));
        }
        let mut found = None;
        for (index, old) in entries.enumerate() {
            if id.is_some() && old.entry["acpMessageId"].is_string() {
                continue;
            }
            if old.fingerprint == fp {
                // 顺序一致时重复内容逐条消费。错位后只接受唯一指纹，避免串用本地身份。
                if index == 0 {
                    return Some(Some(0));
                }
                if found.is_some() {
                    return None;
                }
                found = Some(index);
            }
        }
        Some(found)
    }

    pub(super) fn merge(&mut self, out: &mut Staged, mut incoming: Value) -> Option<()> {
        self.fill(out, 1)?;
        if self.candidates.is_empty() {
            return out.append(&incoming);
        }
        let fp = fingerprint(&incoming)?;
        let mut index = self.locate(&incoming, &fp)?;
        if index != Some(0) {
            self.fill(out, WINDOW)?;
            index = self.locate(&incoming, &fp)?;
        }
        // 有原生回执时只核对命中的回合。缺少回执时仅允许顺序对齐的首个候选，
        // 核对成功后保留本地展示顺序，并记录回放指纹与回执供下次直接匹配。
        let mut equivalent = false;
        if self.provider == "codex"
            && incoming["acpMessageId"].is_string()
            && let Some(i) = index.or(self.aligned.then_some(0))
        {
            let old = &self.candidates[i];
            if old.fingerprint != fp
                && (index.is_some() || old.entry["acpMessageId"].is_null())
                && codex_equivalent(body(&old.entry), body(&incoming)).is_some()
            {
                equivalent = true;
                index = Some(i);
            }
        }
        // 仅在顺序仍对齐且没有可比较的双边回执时，允许逐字核验首个候选。
        let mut delegation = false;
        if index.is_none() && self.aligned {
            let local = &self.candidates.front()?.entry;
            if self.provider == "claude"
                && local["acpMessageId"].is_null()
                && matches_delegation(body(local), body(&incoming), &fp)
            {
                delegation = true;
                index = Some(0);
            } else if !(local["acpMessageId"].is_string() && incoming["acpMessageId"].is_string())
                && steering::continuation(&self.dir, body(local), body(&incoming))
            {
                index = Some(0);
            }
        }
        if out.prior["incomplete"] == true && out.prior["rewindPending"].is_object() {
            // 回退校准只能保留严格按序匹配的前缀，不能用错位或新增记录证明尾部已被删除。
            if index != Some(0) {
                return None;
            }
            self.after_rewind = out.prior["rewindPending"]["after"]
                .as_str()
                .is_some_and(|id| fork::native_reply(body(&incoming)) == Some(id));
        }
        self.aligned = index.is_some();
        let Some(index) = index else {
            // 暂存新增原生回合。所有本地候选仍需在后续回放中逐一匹配。
            return out.append(&incoming);
        };
        let candidate = self.candidates.remove(index)?;
        // 已核对的委派只补子会话，逐项替换主对话会误删本地的授权回执。
        let changed = !delegation && candidate.fingerprint != fp;
        let mut old = candidate.entry;
        let target = if old["version"] == 2 {
            &mut old["turn"]
        } else {
            &mut old
        };
        if self.provider == "codex" {
            let native = if incoming["version"] == 2 {
                &mut incoming["turn"]
            } else {
                &mut incoming
            };
            align_codex_children(target["items"].as_array()?, native["items"].as_array_mut()?)?;
        }
        reconcile(target, body(&incoming), changed && !equivalent)?;
        if changed || (old["acpMessageId"].is_null() && incoming["acpMessageId"].is_string()) {
            // 匿名回放可能只产生裸回合。换代时统一封装，保留已知的原生身份。
            if incoming["version"] != 2 {
                incoming = json!({"version":2,"replayFingerprint":fp});
            }
            if incoming["acpMessageId"].is_null() && old["acpMessageId"].is_string() {
                incoming["acpMessageId"] = old["acpMessageId"].take();
            }
            incoming["turn"] = if old["version"] == 2 {
                old["turn"].take()
            } else {
                old
            };
            out.append(&incoming)
        } else {
            out.append(&old)
        }
    }

    pub(super) fn select(&mut self, out: &mut Staged, mode: Repair, items: &[Value]) -> Option<()> {
        let Some(native) = selective::Native::new(mode, items) else {
            return Some(());
        };
        self.fill(out, 1)?;
        let index = if self
            .candidates
            .front()
            .is_some_and(|v| native.matches(body(&v.entry)))
        {
            0
        } else {
            self.fill(out, WINDOW)?;
            let Some(index) = self
                .candidates
                .iter()
                .position(|v| native.matches(body(&v.entry)))
            else {
                return Some(());
            };
            index
        };
        // 以本地历史为准，跳过的回合原样提交，原生多出的回合不导入。
        for _ in 0..index {
            out.append(&self.candidates.pop_front()?.entry)?;
        }
        let mut entry = self.candidates.pop_front()?.entry;
        let target = if entry["version"] == 2 {
            &mut entry["turn"]
        } else {
            &mut entry
        };
        out.changed |= native.apply(target, items)?;
        out.append(&entry)
    }

    pub(super) fn finish(mut self, out: &mut Staged) -> Option<()> {
        loop {
            self.fill(out, 1)?;
            let Some(candidate) = self.candidates.pop_front() else {
                return Some(());
            };
            // 仅回退后的完整重放可以缩短历史。请求结果不确定时最多移除指定末轮，
            // Agent 主动回退则还须命中公告的原生边界。普通缺行继续拒绝换代。
            let marker = &out.prior["rewindPending"];
            if out.prior["incomplete"] == true
                && out.count > 0
                && out.repair.is_none()
                && marker.is_object()
            {
                let last = marker["last"].is_string()
                    && marker["last"] == body(&candidate.entry)["id"]
                    && self.file.limit() == 0
                    && self.candidates.is_empty()
                    && self.background.is_none();
                let before = marker["before"].is_string()
                    && marker["before"] == candidate.entry["acpMessageId"];
                if last || before || self.after_rewind {
                    return Some(());
                }
            }
            // 完整回放漏行时必须放弃换代，选择性修复则原样保留尾部。
            out.repair?;
            out.append(&candidate.entry)?;
        }
    }
}

// Codex 的 generation 从连接建立时起计数，重连后的实时编号可能与全量回放不同。
// 仅在同一已对齐的父回合内按原生线程和消息 ID 认领，沿用本地前缀以保留工具和附件。
fn align_codex_children(local: &[Value], next: &mut [Value]) -> Option<()> {
    fn replies(items: &[Value]) -> impl Iterator<Item = ((&str, &str), &Value)> {
        let cards: HashMap<_, _> = items
            .iter()
            .filter(|v| v["type"] == "acp_subagent")
            .filter_map(|v| Some((v["id"].as_str()?, v)))
            .collect();
        items
            .iter()
            .filter(|item| item["type"] == "message")
            .filter_map(move |item| {
                let (prefix, message) = item["id"]
                    .as_str()?
                    .split_once("acp:message:assistant:msg_")?;
                let card = *cards.get(prefix)?;
                let session = card["sessionId"].as_str()?;
                let thread = match session.rsplit_once(":generation:") {
                    Some((id, n)) if n.parse::<u32>().is_ok_and(|n| n > 1) => id,
                    _ => session,
                };
                (!message.is_empty()).then_some(((thread, message), card))
            })
    }
    if !next.iter().any(|v| {
        v["type"] == "acp_subagent"
            && v["sessionId"]
                .as_str()
                .is_some_and(|s| s.contains(":generation:"))
    }) {
        return Some(());
    }
    let mut known = HashMap::new();
    for (key, card) in replies(local) {
        if known.insert(key, card).is_some() {
            return None;
        }
    }
    let mut prefixes = HashMap::new();
    let mut sessions = HashMap::new();
    for (key, card) in replies(next) {
        if let Some(old) = known.get(&key)
            && old["id"] != card["id"]
        {
            let prefix = old["id"].as_str()?;
            if prefixes
                .insert(card["id"].as_str()?.to_owned(), prefix)
                .is_some_and(|p| p != prefix)
            {
                return None;
            }
            sessions.insert(card["sessionId"].as_str()?.to_owned(), &old["sessionId"]);
        }
    }
    if prefixes.is_empty() {
        return Some(());
    }
    let mut seen = std::collections::HashSet::new();
    for item in next {
        let id = item["id"].as_str()?;
        let Some(child) = id.strip_prefix("acp:child:") else {
            continue;
        };
        let (_, tail) = child.split_once(':')?;
        if let Some(prefix) = prefixes.get(&id[..id.len() - tail.len()]) {
            item["id"] = json!(format!("{prefix}{tail}"));
        }
        if item["type"] == "acp_subagent" {
            for key in ["sessionId", "parentSessionId"] {
                if let Some(id) = sessions.get(item[key].as_str()?) {
                    item[key] = (*id).clone();
                }
            }
            // 映射冲突时保留原缓存，不能把两个不同委派的记录写进同一命名空间。
            if !seen.insert(item["id"].as_str()?) {
                return None;
            }
        }
    }
    Some(())
}

// 同一原生回合只补齐缺失内容。压缩、子代理和文件卡片不消耗正文序号。
fn reconcile(old: &mut Value, native: &Value, changed: bool) -> Option<()> {
    let items = old["items"].as_array_mut()?;
    let next = native["items"].as_array()?;
    if changed {
        let mut local = items.iter_mut().filter(|v| !local_item(v));
        let mut replay = next.iter().filter(|v| !local_item(v));
        if local.next()?["role"] != "user" || replay.next()?["role"] != "user" {
            return None;
        }
        for before in local {
            let after = replay.next()?;
            if before == after {
                continue;
            }
            if before["type"] == "message"
                && before["role"] == "assistant"
                && after["role"] == "assistant"
                && after["text"]
                    .as_str()?
                    .starts_with(before["text"].as_str()?)
                && (after.get("attachments").is_none()
                    || before["attachments"] == after["attachments"])
            {
                before["text"] = after["text"].clone();
            } else if before["type"] == "tool"
                && after["type"] == "tool"
                && before["id"] == after["id"]
            {
                merge_tool(before, after)?;
            } else {
                return None;
            }
        }
        items.extend(replay.cloned());
    }
    // 只有完整回放验证了正文对齐。按工具 ID 选择性修复时不引入其他原生条目。
    merge_notices(items, next)?;
    supplement(items, next)
}

fn notice(item: &Value) -> bool {
    item["type"] == "compaction"
        || item["id"]
            .as_str()
            .is_some_and(|s| s.starts_with("acp:delegation:") || s.starts_with("acp:child:"))
}

fn merge_notices(items: &mut Vec<Value>, next: &[Value]) -> Option<()> {
    // 先按右侧已知 ID 定位插入点，旧版匿名正文的 ID 不同则按正文序号对齐。
    if next.iter().any(notice) {
        let mut positions = std::collections::HashMap::new();
        let mut body = Vec::new();
        for (i, item) in items.iter().enumerate() {
            positions.insert(item["id"].as_str()?, i);
            if !local_item(item) {
                body.push(i);
            }
        }
        let mut ordinal = next.iter().filter(|item| !local_item(item)).count();
        let mut anchor = None;
        let mut insertions = std::collections::HashMap::<usize, Vec<&Value>>::new();
        let mut replacements = Vec::new();
        for incoming in next.iter().rev() {
            if !local_item(incoming) {
                ordinal -= 1;
            }
            if let Some(&index) = positions.get(incoming["id"].as_str()?) {
                anchor = Some(index);
                if notice(incoming) {
                    replacements.push((index, incoming));
                }
            } else if notice(incoming) {
                let index = anchor
                    .or_else(|| body.get(ordinal).copied())
                    .unwrap_or(items.len());
                insertions.entry(index).or_default().push(incoming);
            }
        }
        for (index, item) in replacements {
            if items[index]["type"] != item["type"] {
                return None;
            }
            items[index]
                .as_object_mut()?
                .extend(item.as_object()?.clone());
        }
        if !insertions.is_empty() {
            let mut merged = Vec::with_capacity(items.len() + insertions.len());
            let end = items.len();
            for (index, item) in items.drain(..).enumerate() {
                if let Some(group) = insertions.remove(&index) {
                    merged.extend(group.into_iter().rev().cloned());
                }
                merged.push(item);
            }
            if let Some(group) = insertions.remove(&end) {
                merged.extend(group.into_iter().rev().cloned());
            }
            *items = merged;
        }
    }
    Some(())
}

pub(super) fn supplement(items: &mut Vec<Value>, next: &[Value]) -> Option<()> {
    // 差异卡片不参与回放指纹，正文一致时也可能需要补齐。
    let mut missing: std::collections::HashMap<_, _> = next
        .iter()
        .filter(|v| derived(v))
        .filter_map(|v| Some((v["id"].as_str()?.strip_suffix(":files")?, v)))
        .collect();
    if !missing.is_empty() {
        for item in items.iter() {
            if let Some(tool) = item["id"].as_str()?.strip_suffix(":files") {
                missing.remove(tool);
            }
        }
        if !missing.is_empty() {
            let mut merged = Vec::with_capacity(items.len() + missing.len());
            for item in items.drain(..) {
                let card = missing.remove(item["id"].as_str()?);
                merged.push(item);
                if let Some(card) = card {
                    merged.push(card.clone());
                }
            }
            *items = merged;
        }
    }
    Some(())
}

fn merge_tool(before: &mut Value, after: &Value) -> Option<()> {
    // 只推进未终结的调用。已落盘的参数、输出或终态冲突时拒绝整次换代。
    if matches!(before["status"].as_str()?, "running" | "pending") {
        before["status"] = after["status"].clone();
    }
    if before["name"] == "Tool" || before["name"] == "" {
        before["name"] = after["name"].clone();
    }
    for (key, value) in after.as_object()? {
        if let Some(existing) = before.get(key)
            && existing != value
        {
            return None;
        }
        before[key] = value.clone();
    }
    Some(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claude_replay_matches_the_same_child_and_launch_without_a_parent_receipt() {
        let child = json!({"id":"acp:child:leaf:","type":"acp_subagent","sessionId":"leaf","parentSessionId":"root"});
        let user = json!({"id":"q","type":"message","role":"user","text":"检查"});
        let receipt = json!({"id":"acp:tool:launch","type":"tool","status":"completed","input":{"subagent_type":"Explore","prompt":"读取文件"}});
        let mut local = json!({"items":[user,receipt,child]});
        let mut native = json!({"items":[user,child]});
        native["items"][1]["parentToolCallId"] = json!("launch");
        let fp = fingerprint(&native).unwrap();
        assert_ne!(fingerprint(&local).unwrap(), fp);
        assert!(matches_delegation(&local, &native, &fp));
        local["items"][0]["text"] = json!("不同的问题");
        assert!(!matches_delegation(&local, &native, &fp));
        local["items"][0] = user;
        local["items"][2]["parentToolCallId"] = json!("launch");
        assert!(matches_delegation(&local, &native, &fp));
        local["items"][2]["parentToolCallId"] = json!("conflict");
        assert!(!matches_delegation(&local, &native, &fp));
        local["items"][2]["parentToolCallId"] = json!("launch");
        native["items"][1]["parentSessionId"] = json!("unrelated");
        assert!(!matches_delegation(&local, &native, &fp));
        native["items"][1]["parentSessionId"] = json!("root");
        native["items"][1]["sessionId"] = json!("other");
        assert!(!matches_delegation(&local, &native, &fp));
        native["items"][1]["sessionId"] = json!("leaf");
        native["items"][1]["parentToolCallId"] = json!("other");
        assert!(!matches_delegation(&local, &native, &fp));
    }

    #[test]
    fn history_compaction_merges_once_before_existing_notice() {
        let mut local = json!({"items":[{"id":"q"},{"id":"acp:compaction:b","type":"compaction","summary":"保留"},{"id":"a"}]});
        let native = json!({"items":[{"id":"user"},{"id":"acp:compaction:a","type":"compaction"},{"id":"acp:compaction:b","type":"compaction","status":"completed"},{"id":"reply"}]});
        for _ in 0..2 {
            reconcile(&mut local, &native, false).unwrap();
            assert_eq!(local["items"].as_array().unwrap().len(), 4);
            assert_eq!(local["items"][1]["id"], "acp:compaction:a");
            assert_eq!(local["items"][2]["summary"], "保留");
            assert_eq!(local["items"][2]["status"], "completed");
        }
    }

    #[test]
    fn history_equal_fingerprint_restores_missing_diff_once() {
        let tool = json!({"id":"acp:tool:edit","type":"tool","name":"编辑","output":"本地输出"});
        let card = json!({"id":"acp:tool:edit:files","type":"file_change","changes":[]});
        let reply = json!({"id":"reply","type":"message","role":"assistant","text":"完成"});
        let mut local = json!({"items":[tool,reply]});
        let native = json!({"items":[tool,card,reply]});
        for _ in 0..2 {
            reconcile(&mut local, &native, false).unwrap();
            assert_eq!(local, native);
        }
    }
}
