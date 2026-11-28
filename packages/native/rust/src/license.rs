//! license 基线（deployment.md 路线 ③：防「拷贝用」的商业保护抓手）。
//!
//! 设计（离线基线，在线激活为后续可选）：
//! - Ed25519 签名的 license 串：`base64(payloadJson) + "." + base64(signature)`；
//! - 私钥**只在签发侧**（操作员本机），公钥随服务端分发（env 或内嵌）；
//! - 载荷 JSON 形状：`{ customer, issuedAt, expiresAt?, features? }`——expiresAt 为
//!   RFC3339（`new Date().toISOString()` 同构），缺省视为不过期；
//! - 三个函数都暴露（generate/sign/verify）：签发走操作员本机的 node + 本绑定，
//!   私钥永不进仓库/产物；verify 在服务端启动期调用（main.ts 钩子，非严格默认）。
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use napi::Result;
use napi_derive::napi;
use serde_json::Value;

#[napi(object)]
pub struct LicenseKeypair {
  /// base64（32 字节），随服务端分发
  pub public_key: String,
  /// base64（32 字节），只在签发侧保存
  pub private_key: String,
}

#[napi(object)]
pub struct LicenseCheck {
  pub ok: bool,
  /// 失败原因（形状/签名/过期）；成功为 None
  pub reason: Option<String>,
  /// 验签通过的载荷原文（JSON 字符串）；失败为 None
  pub payload: Option<String>,
}

/// 生成 Ed25519 密钥对（签发侧工具；公钥进服务端配置）
#[napi]
pub fn license_keypair_generate() -> LicenseKeypair {
  let mut rng = rand::rngs::OsRng;
  let signing = SigningKey::generate(&mut rng);
  LicenseKeypair {
    public_key: BASE64.encode(signing.verifying_key().as_bytes()),
    private_key: BASE64.encode(signing.as_bytes()),
  }
}

/// 签发：payload（JSON 字符串）+ 私钥（base64）→ license 串
#[napi]
pub fn license_sign(payload: String, private_key: String) -> Result<String> {
  let key_bytes: [u8; 32] = BASE64
    .decode(private_key.trim())
    .map_err(|e| napi::Error::from_reason(format!("私钥不是合法 base64：{}", e)))?
    .try_into()
    .map_err(|_| napi::Error::from_reason("私钥必须是 32 字节（base64）".to_string()))?;
  let signing = SigningKey::from_bytes(&key_bytes);
  // 载荷必须是合法 JSON（防止签出永远无法被结构化消费的串）
  let parsed: Value = serde_json::from_str(&payload)
    .map_err(|e| napi::Error::from_reason(format!("payload 不是合法 JSON：{}", e)))?;
  let canonical = serde_json::to_string(&parsed)
    .map_err(|e| napi::Error::from_reason(format!("payload 序列化失败：{}", e)))?;
  let signature = signing.sign(canonical.as_bytes());
  Ok(format!("{}.{}", BASE64.encode(canonical.as_bytes()), BASE64.encode(signature.to_bytes())))
}

/// 校验：license 串 + 公钥（base64）+ 当前时间（RFC3339）→ 形状/签名/过期三道检查
#[napi]
pub fn license_verify(license: String, public_key: String, now_iso: String) -> LicenseCheck {
  let fail = |reason: &str| LicenseCheck { ok: false, reason: Some(reason.to_string()), payload: None };

  let Some((payload_part, signature_part)) = license.trim().split_once('.') else {
    return fail("license 形状必须是 base64(payload).base64(signature)");
  };
  let payload_bytes = match BASE64.decode(payload_part) {
    Ok(bytes) => bytes,
    Err(e) => return fail(&format!("payload 不是合法 base64：{}", e)),
  };
  let signature_bytes: [u8; 64] = match BASE64.decode(signature_part).map_err(|e| format!("{}", e)) {
    Ok(bytes) => match bytes.try_into() {
      Ok(bytes) => bytes,
      Err(_) => return fail("签名必须是 64 字节"),
    },
    Err(e) => return fail(&format!("签名不是合法 base64：{}", e)),
  };
  let key_bytes: [u8; 32] = match BASE64.decode(public_key.trim()) {
    Ok(bytes) => match bytes.try_into() {
      Ok(bytes) => bytes,
      Err(_) => return fail("公钥必须是 32 字节（base64）"),
    },
    Err(e) => return fail(&format!("公钥不是合法 base64：{}", e)),
  };
  let verifying = match VerifyingKey::from_bytes(&key_bytes) {
    Ok(key) => key,
    Err(e) => return fail(&format!("公钥无法构造验证器：{}", e)),
  };
  let signature = Signature::from_bytes(&signature_bytes);
  if verifying.verify(&payload_bytes, &signature).is_err() {
    return fail("签名验证失败（载荷被篡改或公钥不匹配）");
  }

  let payload_text = String::from_utf8_lossy(&payload_bytes).to_string();
  let payload_json: Value = match serde_json::from_str(&payload_text) {
    Ok(value) => value,
    Err(e) => return fail(&format!("载荷不是合法 JSON：{}", e)),
  };
  if let Some(expires_at) = payload_json.get("expiresAt") {
    let expires = match expires_at.as_str().map(chrono::DateTime::parse_from_rfc3339) {
      Some(Ok(parsed)) => parsed,
      _ => return fail("expiresAt 必须是 RFC3339 时间串（如 new Date().toISOString()）"),
    };
    let now = match chrono::DateTime::parse_from_rfc3339(&now_iso) {
      Ok(now) => now,
      Err(e) => return fail(&format!("now 不是合法 RFC3339：{}", e)),
    };
    if now > expires {
      return fail(&format!("license 已过期（expiresAt={}）", expires));
    }
  }
  LicenseCheck { ok: true, reason: None, payload: Some(payload_text) }
}
