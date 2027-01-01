use super::*;

// 只在正常空闲退出或切换文件访问范围时，通过原入口的私有控制通道交还内存快照。
// 不落盘，不转交 Cookie 明文。重启入口、崩溃或时钟倒退均要求重新配对。
#[derive(Clone, serde::Serialize, Deserialize)]
pub struct Resume {
    saved: SystemTime,
    active: Vec<([u8; 32], Duration)>,
    failures: Vec<(IpAddr, Duration, u8)>,
}

impl Sessions {
    pub fn snapshot(&self) -> Resume {
        let saved = SystemTime::now();
        let now = Instant::now();
        Resume {
            saved,
            active: self
                .active
                .iter()
                .map(|(id, (start, _, _))| (*id, now.duration_since(*start)))
                .collect(),
            failures: self
                .failures
                .iter()
                .map(|(ip, (start, n))| (*ip, now.duration_since(*start), *n))
                .collect(),
        }
    }

    pub fn restore(&mut self, access: &Access, snapshot: Resume) {
        let now = Instant::now();
        let Ok(elapsed) = snapshot.saved.elapsed() else {
            return;
        };
        // 配对有效期和错误次数窗口都从首次请求计算，唤醒不能续期或清除限流。
        let started = |age: Duration| now.checked_sub(age.saturating_add(elapsed));
        for (id, age) in snapshot.active {
            let Some(start) = started(age) else { continue };
            let end = match access.session_ttl_ms {
                Some(ms) => {
                    let Some(end) = start
                        .checked_add(Duration::from_millis(ms))
                        .filter(|end| *end > now)
                    else {
                        continue;
                    };
                    Some(end)
                }
                None => None,
            };
            self.active.insert(id, (start, end, watch::channel(()).0));
        }
        for (ip, age, n) in snapshot.failures {
            if let Some(start) = started(age)
                && now.duration_since(start) < Duration::from_secs(60)
            {
                self.failures.insert(ip, (start, n));
            }
        }
    }
}

#[test]
fn waking_uses_remaining_lifetime_for_sessions_and_rate_limits() {
    let access = Access {
        pairing_code: Credential::Code("test".into()),
        session_ttl_ms: Some(60_000),
    };
    let session = |value: &str| {
        let mut headers = HeaderMap::new();
        headers.insert(
            header::COOKIE,
            format!("codexly_session={value}").parse().unwrap(),
        );
        headers
    };
    let mut sessions = Sessions::default();
    let start = Instant::now();
    let snapshot = Resume {
        saved: SystemTime::now() - Duration::from_secs(10),
        active: vec![
            (fingerprint("live"), Duration::from_secs(20)),
            (fingerprint("expired"), Duration::from_secs(51)),
        ],
        failures: vec![(IpAddr::from([127, 0, 0, 1]), Duration::from_secs(51), 5)],
    };
    sessions.restore(&access, snapshot);
    let deadline = sessions.session(&session("live")).unwrap().0.unwrap();
    assert!(deadline.saturating_duration_since(start) < Duration::from_secs(31));
    assert!(sessions.session(&session("expired")).is_none());
    assert!(sessions.failures.is_empty());
}
