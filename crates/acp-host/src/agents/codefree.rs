use super::*;
use base64::{
    Engine as _,
    engine::general_purpose::{STANDARD_PAD_INDIFFERENT, URL_SAFE_PAD_INDIFFERENT},
};
use futures_util::StreamExt;
use reqwest::Url;
use std::{future::pending, time::Duration};
use tokio::{process::ChildStderr, sync::oneshot, time::timeout};
use tokio_util::codec::{FramedRead, LinesCodec};

pub(super) const ENGINE: &str = "acp-codefree-o";
pub(super) const AUTH_REQUIRED: &str = "ACP_AUTH_REQUIRED";
pub(super) const METHOD: &str = "codefree-browser";
const ORIGIN: &str = "https://www.srdcloud.cn";
const PREFIX: &str = "https://www.srdcloud.cn/login/oauth/authorize?";

// 只接受本次进程发出的厂商链接。回调地址从 state 提取，界面只能提交授权码。
fn authorization(line: &str) -> Option<(Url, Url)> {
    let raw = line
        .get(line.find(PREFIX)?..)?
        .split(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | '\x1b'))
        .next()?;
    if raw.len() > PREFIX.len() + 4096
        || raw.contains(['\\', '#'])
        || raw.chars().any(char::is_control)
    {
        return None;
    }
    let url = Url::parse(raw).ok()?;
    let mut state = None;
    let mut response = None;
    let mut redirect = None;
    let mut challenge = None;
    for (key, value) in url.query_pairs() {
        let field = match key.as_ref() {
            "state" => &mut state,
            "response_type" => &mut response,
            "redirect_uri" => &mut redirect,
            "code_challenge" => &mut challenge,
            _ => continue,
        };
        if field.replace(value).is_some() {
            return None;
        }
    }
    let state = state?;
    if state.len() > 2048
        || response? != "code"
        || redirect? != "https://www.srdcloud.cn/login/oauth-srdcloud-redirect"
        || challenge?.is_empty()
    {
        return None;
    }
    let decoded = STANDARD_PAD_INDIFFERENT
        .decode(state.as_bytes())
        .or_else(|_| URL_SAFE_PAD_INDIFFERENT.decode(state.as_bytes()))
        .ok()?;
    let target = std::str::from_utf8(&decoded).ok()?;
    if target.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return None;
    }
    let port = target
        .strip_prefix("http://127.0.0.1:")?
        .split_once("/oauth2callback?")?
        .0;
    if !port.bytes().all(|b| b.is_ascii_digit()) || port.parse::<u16>().ok()? == 0 {
        return None;
    }
    let callback = Url::parse(target).ok()?;
    let mut pairs = callback.query_pairs();
    if callback.fragment().is_some()
        || pairs.count() != 2
        || !callback
            .query_pairs()
            .any(|(k, v)| k == "from" && v == "codefree-o")
        || !pairs.any(|(k, v)| {
            k == "randomCode" && v.len() == 4 && v.bytes().all(|b| b.is_ascii_digit())
        })
    {
        return None;
    }
    Some((url, callback))
}

struct Offer {
    form: Value,
    link: Value,
    answer: Option<oneshot::Sender<Option<String>>>,
}

#[derive(Default)]
pub(super) struct Login(RefCell<Option<Offer>>);

impl Login {
    pub(super) fn answer(&self, input: &Value, attempt: &str) -> Result<Value> {
        let mut login = self.0.borrow_mut();
        let active = login.as_mut().filter(|o| o.form["turnId"] == attempt);
        if input.get("requestId").is_some() {
            let offer = active.ok_or(FAILED)?;
            let resolution = &input["resolution"];
            if input["requestId"] != offer.form["requestId"] {
                return Err(FAILED);
            }
            let content = &resolution["content"];
            let answer = match resolution["action"].as_str() {
                Some("accept") if content.as_object().is_some_and(|m| m.len() == 1) => {
                    let code = content["code"].as_str().ok_or(FAILED)?.trim();
                    if code.is_empty()
                        || code.len() > 4096
                        || !code
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b"._~+/=-".contains(&b))
                    {
                        return Err(FAILED);
                    }
                    Some(code.to_owned())
                }
                Some("cancel" | "decline") if content.is_null() => None,
                _ => return Err(FAILED),
            };
            // 校验成功后才消费答复权。其他客户端的重复提交和迟到答复均不会再次转发。
            offer
                .answer
                .take()
                .ok_or(FAILED)?
                .send(answer)
                .map_err(|_| FAILED)?;
            return Ok(json!([offer.link]));
        }
        Ok(match active {
            Some(o) if o.answer.is_some() => json!([o.form, o.link]),
            Some(o) => json!([o.link]),
            None => json!([]),
        })
    }
}

fn prompt(attempt: &str, mode: &str, message: &str) -> Value {
    elicitation::prompt(ENGINE, attempt, "CodeFree O", mode, message)
}

impl Login {
    async fn offer(&self, attempt: &str, url: Url, mut callback: Url) -> Result<Value> {
        let mut link = prompt(
            attempt,
            "url",
            "打开 CodeFree O 授权页，登录后将自动尝试回调。 Open the CodeFree O authorization page to sign in.",
        );
        link["url"] = json!(url.as_str());
        link["status"] = json!("resolved");
        link["externalStatus"] = json!("opened");
        let mut form = prompt(
            attempt,
            "form",
            "自动回调未完成时，粘贴授权页显示的授权码。 If the callback does not complete, paste the authorization code.",
        );
        form["fields"] = json!([{"id":"code","type":"string","title":"授权码 / Authorization code","required":true,
            "minLength":1,"maxLength":4096,"description":null,"defaultValue":null,"format":null}]);
        let (tx, rx) = oneshot::channel();
        self.0.replace(Some(Offer {
            form,
            link,
            answer: Some(tx),
        }));
        // 认证结束或取消时同步撤销表单和链接，授权码不写入消息历史、日志或磁盘。
        struct Active<'a>(&'a RefCell<Option<Offer>>);
        impl Drop for Active<'_> {
            fn drop(&mut self) {
                self.0.take();
            }
        }
        let _active = Active(&self.0);
        tokio::spawn(async move {
            codexly_service::browser::open_browser(url.as_str()).await;
        });
        let code = rx.await.map_err(|_| FAILED)?.ok_or(FAILED)?;
        callback.query_pairs_mut().append_pair("code", &code);
        // 同机浏览器可能抢先完成回调。HTTP 成功或监听器已关闭均须等待原 ACP 进程确认。
        let confirm = async {
            let client = reqwest::Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(10))
                .build()
                .map_err(|_| FAILED)?;
            match client.get(callback).header("origin", ORIGIN).send().await {
                Ok(r) if r.status().is_success() => (),
                Err(e) if refused_or_reset(&e) => (),
                _ => return Err(FAILED),
            }
            pending().await
        };
        timeout(Duration::from_secs(30), confirm)
            .await
            .map_err(|_| FAILED)?
    }
}

fn refused_or_reset(mut e: &(dyn std::error::Error + 'static)) -> bool {
    while let Some(cause) = e.source() {
        if let Some(io) = cause.downcast_ref::<io::Error>()
            && matches!(
                io.kind(),
                io::ErrorKind::ConnectionRefused | io::ErrorKind::ConnectionReset
            )
        {
            return true;
        }
        e = cause;
    }
    false
}

pub(super) async fn monitor(stderr: ChildStderr, login: Option<(&Login, &str)>) -> Result<Value> {
    let mut lines = FramedRead::new(stderr, LinesCodec::new_with_max_length(16 * 1024));
    while let Some(line) = lines.next().await {
        let Ok(line) = line else { continue };
        let Some((url, callback)) = authorization(&line) else {
            continue;
        };
        let Some((login, attempt)) = login else {
            return Ok(connection::signed_out());
        };
        // 只展示第一个有效地址。继续消费 stderr，避免厂商日志填满管道使握手挂起。
        return tokio::select! {
            result=login.offer(attempt,url,callback)=>result,
            _=async{while lines.next().await.is_some(){} pending::<()>().await}=>unreachable!(),
        };
    }
    pending().await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_vendor_urls_with_a_single_loopback_callback_are_accepted() {
        let valid = "http://127.0.0.1:8080/oauth2callback?from=codefree-o&randomCode=1234";
        let link = |target: &str| {
            format!(
                "{PREFIX}response_type=code&redirect_uri={ORIGIN}/login/oauth-srdcloud-redirect&code_challenge=test&state={}",
                URL_SAFE_PAD_INDIFFERENT.encode(target)
            )
        };
        assert_eq!(authorization(&link(valid)).unwrap().1.as_str(), valid);
        for target in [
            valid.replace("127.0.0.1", "localhost"),
            valid.replace(":8080", ""),
            valid.replace(":8080", ":8080@elsewhere"),
            valid.replace("1234", "123"),
            valid.replace("oauth2callback", "other"),
            format!("{valid}&code=extra"),
            format!("{valid}#fragment"),
        ] {
            assert!(authorization(&link(&target)).is_none(), "{target}")
        }
        for url in [
            link(valid).replace("www.srdcloud.cn", "other.invalid"),
            link(valid).replace("response_type=code", "response_type=token"),
            format!("{}&state=other", link(valid)),
        ] {
            assert!(authorization(&url).is_none());
        }
    }
}
