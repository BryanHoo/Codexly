use std::collections::HashSet;

use serde_json::Value;

use super::{TaskActivityState, TaskActivityStatus};

#[derive(Clone, Debug, Default)]
pub(super) struct AsyncQuestions {
    pending: Vec<(String, Vec<String>)>,
    resolved: HashSet<String>,
    answers: HashSet<String>,
    turn_id: Option<String>,
}

fn is_question_item(item: &Value) -> bool {
    item["type"] == "message"
        && item["role"] == "assistant"
        && item["questions"]
            .as_array()
            .is_some_and(|questions| !questions.is_empty())
}

pub fn is_question(event: &Value) -> bool {
    event["type"] == "item.completed" && is_question_item(&event["payload"]["item"])
}

impl AsyncQuestions {
    pub(super) fn is_pending(&self) -> bool {
        !self.pending.is_empty()
    }

    pub(super) fn begin_turn(&mut self, id: Option<&str>) {
        if let Some(id) = id {
            if self
                .turn_id
                .as_deref()
                .is_some_and(|previous| previous != id)
            {
                // 重连时可能错过 turn.started，上一轮的未回答项不可带入新回合。
                *self = Self::default();
            }
            if self.turn_id.is_none() {
                self.turn_id = Some(id.to_owned());
            }
        }
    }

    pub(super) fn restore(&mut self, turn: &Value) {
        self.begin_turn(turn["id"].as_str());
        for item in turn["items"].as_array().into_iter().flatten() {
            self.observe(item);
        }
    }

    fn observe(&mut self, item: &Value) -> bool {
        if is_question_item(item) {
            let Some(id) = item["id"].as_str() else {
                return false;
            };
            if self.resolved.contains(id) || self.pending.iter().any(|(key, _)| key == id) {
                return false;
            }
            let titles = item["questions"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|question| question["title"].as_str().map(str::to_owned))
                .collect();
            self.pending.push((id.to_owned(), titles));
            return true;
        }
        if item["type"] != "message" || item["role"] != "user" {
            return false;
        }
        let Some(text) = item["text"].as_str() else {
            return false;
        };
        // 同一份快照或事件可能再次到达。先前的回复不能消费随后同名的新问题。
        if item["id"]
            .as_str()
            .is_some_and(|id| self.answers.contains(id))
        {
            return false;
        }
        // 只识别问答表单生成的完整回答，普通用户消息不能提前清除待回答状态。
        let Some(index) = self
            .pending
            .iter()
            .rposition(|(_, titles)| matches_answer(titles, text))
        else {
            return false;
        };
        if let Some(id) = item["id"].as_str() {
            self.answers.insert(id.to_owned());
        }
        let (id, _) = self.pending.remove(index);
        self.resolved.insert(id);
        true
    }

    fn resolve(&mut self, id: &str) -> bool {
        self.resolved.insert(id.to_owned());
        let before = self.pending.len();
        self.pending.retain(|(key, _)| key != id);
        before != self.pending.len()
    }
}

pub(crate) fn matches_answer(titles: &[String], text: &str) -> bool {
    let mut remainder = text.trim();
    for (index, title) in titles.iter().enumerate() {
        let prefix = format!(
            "{}\n",
            if index == 0 {
                title.trim_start()
            } else {
                title
            }
        );
        let Some(rest) = remainder.strip_prefix(&prefix) else {
            return false;
        };
        remainder = rest;
        let Some(next) = titles.get(index + 1) else {
            return !remainder.trim().is_empty();
        };
        let boundary = format!("\n\n{next}\n");
        let Some(offset) = remainder.find(&boundary) else {
            return false;
        };
        if remainder[..offset].trim().is_empty() {
            return false;
        }
        remainder = &remainder[offset + 2..];
    }
    false
}

impl TaskActivityState {
    pub(super) fn apply_async_question_event(
        &mut self,
        project_id: &str,
        task_id: &str,
        event: &Value,
    ) -> bool {
        if !is_question(event) && self.activity_index(project_id, task_id).is_none() {
            return false;
        }
        let record = self.ensure_activity(project_id, task_id);
        if let Some(id) = event["turnId"].as_str() {
            match record.async_questions.turn_id.as_deref() {
                Some(current) if current != id => return false,
                None => record.async_questions.turn_id = Some(id.to_owned()),
                _ => {}
            }
        }
        if !record.async_questions.observe(&event["payload"]["item"]) {
            return false;
        }
        record.terminal = None;
        record.snapshot.status = record.active_status();
        true
    }

    pub fn resolve_async_question(&mut self, project_id: &str, task_id: &str, id: &str) -> bool {
        let Some(index) = self.activity_index(project_id, task_id) else {
            return false;
        };
        let record = &mut self.activities[index];
        if !record.async_questions.resolve(id) {
            return false;
        }
        if !record.async_questions.is_pending()
            && record.pending_request_ids.is_empty()
            && record.snapshot.status == TaskActivityStatus::Waiting
        {
            record.snapshot.status = TaskActivityStatus::Running;
        }
        true
    }
}
