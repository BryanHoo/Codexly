use super::*;
use argon2::Argon2;
use subtle::ConstantTimeEq;
use tokio::sync::Semaphore;

// CLI 和嵌入入口保留原有字符串配对码。设置页只保存验证值，旧后台无法将它误当作明文密码。
#[derive(Clone, serde::Serialize, Deserialize)]
#[serde(untagged)]
pub enum Credential {
    Code(String),
    Saved(Verifier),
}

#[derive(Clone, serde::Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Verifier {
    salt: [u8; 16],
    hash: [u8; 32],
}

impl Verifier {
    fn derive(value: &str, salt: [u8; 16]) -> io::Result<Self> {
        let mut hash = [0; 32];
        Argon2::default()
            .hash_password_into(value.as_bytes(), &salt, &mut hash)
            .map_err(|_| io::Error::other("Password hashing failed"))?;
        Ok(Self { salt, hash })
    }

    pub async fn new(value: String) -> io::Result<Self> {
        tokio::task::spawn_blocking(move || {
            let mut salt = [0; 16];
            getrandom::fill(&mut salt).map_err(|_| io::Error::other("Randomness unavailable"))?;
            Self::derive(&value, salt)
        })
        .await?
    }
}

impl Credential {
    pub(super) async fn verify(&self, code: &str) -> io::Result<bool> {
        match self {
            Self::Code(plain) => Ok(bool::from(fingerprint(code).ct_eq(&fingerprint(plain)))),
            Self::Saved(verifier) => {
                // 所有入口共享上限。许可随阻塞任务释放，请求提前断开也不会绕过内存上限。
                static SLOTS: Semaphore = Semaphore::const_new(2);
                let slot = SLOTS.try_acquire().map_err(io::Error::other)?;
                let code = code.to_owned();
                let expected = verifier.clone();
                tokio::task::spawn_blocking(move || {
                    let _slot = slot;
                    let actual = Verifier::derive(&code, expected.salt)?;
                    Ok(bool::from(actual.hash.ct_eq(&expected.hash)))
                })
                .await?
            }
        }
    }
}
