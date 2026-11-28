/**
 * @modu/native —— modu 原生内核（napi-rs）。
 *
 * 核心层下沉（deployment.md 核心层·目标态）：
 *  - lib.rs：数据范围 filter builder（iam/model.ts `scopeFilter` + iam/scopeConditions.ts 三通道）；
 *  - grow.rs：生成内核（grow/generator.ts + grow/fingerprint.ts + resourceStore auto* 启发式）；
 *  - license.rs：license 基线（Ed25519 签发/校验，路线 ③）。
 * 语义纪律：TS 实现是**语义源**，本 crate 是原生镜像；`npm run verify:native` 用同一语料
 * 逐例深度相等（parity）守护。浏览器路径仍走 TS（.node 进不了浏览器）。
 */
pub mod grow;
pub mod license;

use napi_derive::napi;
use serde_json::{json, Value};

/// IamOrg 的下沉视图：只取 scopeFilter 需要的字段（id/path），多余字段被忽略
#[napi(object)]
pub struct JsIamOrg {
  pub id: String,
  pub path: String,
}

#[napi(object)]
pub struct JsScopeContext {
  pub user_id: String,
  /// 用户主组织
  pub org_id: Option<String>,
  /// 用户主组织的物化路径（形如 /root/abc/，用于子树前缀匹配）
  pub org_path: Option<String>,
}

/// TS ScopeFilter 的镜像：orgIds 为 null = 不限制，Some(vec![]) = 什么都看不到
#[napi(object)]
pub struct JsScopeFilter {
  pub org_ids: Option<Vec<String>>,
  pub owner_only: bool,
}

/// isOrgWithin（model.ts）：物化路径前缀匹配（含自身）
fn is_org_within(path: &str, ancestor_path: &str) -> bool {
  path == ancestor_path || path.starts_with(ancestor_path)
}

/// TS ScopeFilter 的 JSON 形状（{ orgIds: string[] | null, ownerOnly: boolean }）。
/// napi v3 对象字段的 Option<…> 输出会**省键**而非 null，故手工构造保证形状逐字节一致。
fn scope_filter_value(org_ids: Option<Vec<String>>, owner_only: bool) -> Value {
  json!({ "orgIds": org_ids, "ownerOnly": owner_only })
}

/// scopeFilter（iam/model.ts，铁律 7 唯一判定入口）的原生实现，逐分支同语义：
/// tenant/self → orgIds=null；own_org 恒为数组（orgId 真值判定，空串同缺省）；
/// own_org_subtree 无 path → []；custom 缺 scopeOrgIds → []；未知 scope → []。
#[napi]
pub fn scope_filter(
  scope: String,
  context: JsScopeContext,
  orgs: Vec<JsIamOrg>,
  scope_org_ids: Option<Vec<String>>,
) -> Value {
  match scope.as_str() {
    "tenant" => scope_filter_value(None, false),
    // 仅本人：组织不设限，但必须追加属主条件
    "self" => scope_filter_value(None, true),
    "own_org" => scope_filter_value(
      Some(context.org_id.filter(|id| !id.is_empty()).map(|id| vec![id]).unwrap_or_default()),
      false,
    ),
    "own_org_subtree" => match context.org_path {
      // 无 path = 无从判定子树 → 什么都看不到（绝不退化成不限制）
      None => scope_filter_value(Some(vec![]), false),
      Some(ancestor) => scope_filter_value(
        Some(
          orgs
            .iter()
            .filter(|org| is_org_within(&org.path, &ancestor))
            .map(|org| org.id.clone())
            .collect(),
        ),
        false,
      ),
    },
    "custom" => scope_filter_value(Some(scope_org_ids.unwrap_or_default()), false),
    // 未知 scope = 什么都看不到（与 TS default 分支一致）
    _ => scope_filter_value(Some(vec![]), false),
  }
}

/// JS 语义的 String() 强转（apply/rest 条件比较需要）：undefined/null/number/bool/array/object
fn js_string(value: Option<&Value>) -> String {
  match value {
    None => "undefined".to_string(),
    Some(Value::Null) => "null".to_string(),
    Some(Value::String(s)) => s.clone(),
    Some(Value::Bool(b)) => b.to_string(),
    Some(Value::Number(n)) => {
      if let Some(i) = n.as_i64() {
        i.to_string()
      } else if let Some(u) = n.as_u64() {
        u.to_string()
      } else {
        match n.as_f64() {
          Some(f) if f == f.trunc() && f.abs() < 1e21 => format!("{:.0}", f),
          Some(f) => format!("{}", f),
          None => String::new(),
        }
      }
    }
    Some(Value::Array(items)) => items.iter().map(|v| js_string(Some(v))).collect::<Vec<_>>().join(","),
    Some(Value::Object(_)) => "[object Object]".to_string(),
  }
}

fn cond_kind(item: &Value) -> &str {
  item.get("kind").and_then(|k| k.as_str()).unwrap_or("")
}

fn has_const_false(conditions: &[Value]) -> bool {
  conditions.iter().any(|item| cond_kind(item) == "constFalse")
}

/// toScopeConditions（scopeConditions.ts）：ScopeFilter → 规范化条件。
/// orgIds=[] 或 self 无 userId → constFalse（什么都看不到，绝不能退化成不限制）。
/// filter 为 TS ScopeFilter 形状的对象（orgIds: string[] | null——**napi v3 对象字段的
/// Option<…> 拒收 JS null，故手工解析**）；opts 键与 TS 相同：
/// orgField/ownerField/userId/tenantId/tenantField；
/// tenantId/userId 按 JS 真值语义（空串视为未提供），字段名按 ?? 语义（仅 null/undefined 走默认）。
#[napi]
pub fn to_scope_conditions(filter: Value, opts: Value) -> napi::Result<Vec<Value>> {
  let org_ids: Option<Vec<String>> = match filter.get("orgIds") {
    None | Some(Value::Null) => None,
    Some(Value::Array(items)) => Some(
      items
        .iter()
        .map(|v| {
          v.as_str()
            .map(String::from)
            .ok_or_else(|| napi::Error::from_reason("orgIds 元素必须是 string".to_string()))
        })
        .collect::<napi::Result<Vec<String>>>()?,
    ),
    Some(other) => return Err(napi::Error::from_reason(format!("orgIds 必须是 null 或 string[]：{}", other))),
  };
  let owner_only = filter.get("ownerOnly").and_then(|v| v.as_bool()).unwrap_or(false);
  let filter = JsScopeFilter { org_ids, owner_only };
  let opt_str = |key: &str| opts.get(key).and_then(|v| v.as_str()).map(|s| s.to_string());
  let truthy_str = |key: &str| opt_str(key).filter(|s| !s.is_empty());
  // ?? 语义：空串是合法字段名（与 TS `opts.orgField ?? "org_id"` 一致）
  let nullish_str = |key: &str| opts.get(key).and_then(|v| v.as_str()).map(|s| s.to_string());
  // 与 TS 逐字段对齐：只有 tenantField 有 ?? 默认；orgField/ownerField 由调用方显式提供
  // （TS 契约：缺省时条件里 field 为 undefined、pgWhere 会抛错——调用方契约禁止该输入）
  let org_field = nullish_str("orgField");
  let owner_field = nullish_str("ownerField");
  let tenant_field = nullish_str("tenantField").unwrap_or_else(|| "tenant_id".into());
  let tenant_id = truthy_str("tenantId");
  let user_id = truthy_str("userId");

  let mut out: Vec<Value> = Vec::new();
  if let Some(tid) = tenant_id {
    out.push(json!({ "kind": "tenantEq", "field": tenant_field, "value": tid }));
  }
  match &filter.org_ids {
    None => {}
    Some(ids) => {
      if ids.is_empty() {
        return Ok(vec![json!({ "kind": "constFalse" })]);
      }
      out.push(json!({ "kind": "orgIn", "field": org_field, "values": ids }));
    }
  }
  if filter.owner_only {
    match user_id {
      None => return Ok(vec![json!({ "kind": "constFalse" })]),
      Some(uid) => out.push(json!({ "kind": "ownerEq", "field": owner_field, "value": uid })),
    }
  }
  Ok(out)
}

/// scopeConditionsFor（scopeConditions.ts 便捷入口）：五档 scope → 条件
#[napi]
pub fn scope_conditions_for(
  scope: String,
  context: JsScopeContext,
  orgs: Vec<JsIamOrg>,
  scope_org_ids: Option<Vec<String>>,
  opts: Value,
) -> napi::Result<Vec<Value>> {
  to_scope_conditions(scope_filter(scope, context, orgs, scope_org_ids), opts)
}

fn pg_ident(field: &str) -> String {
  format!("\"{}\"", field.replace('"', "\"\""))
}

/// PG WHERE 片段（数据库执行）；空条件 = TRUE（不限制），constFalse = FALSE。
/// 参数编号与 TS 相同：push 后取 1-based 序号；orgIn 把整组 values 作为一个 text[] 参数。
#[napi(object)]
pub struct PgWhere {
  pub sql: String,
  pub params: Vec<Value>,
}

#[napi]
pub fn pg_where(conditions: Vec<Value>) -> PgWhere {
  if has_const_false(&conditions) {
    return PgWhere { sql: "FALSE".into(), params: vec![] };
  }
  let mut parts: Vec<String> = Vec::new();
  let mut params: Vec<Value> = Vec::new();
  for item in &conditions {
    match cond_kind(item) {
      "orgIn" => {
        let field = item.get("field").and_then(|v| v.as_str()).unwrap_or("");
        let values = item.get("values").cloned().unwrap_or_else(|| Value::Array(vec![]));
        params.push(values);
        parts.push(format!("{} = any(${}::text[])", pg_ident(field), params.len()));
      }
      "ownerEq" | "tenantEq" => {
        let field = item.get("field").and_then(|v| v.as_str()).unwrap_or("");
        let value = item.get("value").cloned().unwrap_or(Value::Null);
        params.push(value);
        parts.push(format!("{} = ${}", pg_ident(field), params.len()));
      }
      _ => {}
    }
  }
  PgWhere {
    sql: if parts.is_empty() { "TRUE".into() } else { parts.join(" AND ") },
    params,
  }
}

/// applyScopeConditions（scopeConditions.ts）：行过滤（Mock/数据代理语义的参考实现）。
/// 字段取值经 JS 语义的 String() 强转后比较（缺失=undefined、null="null"、数字按 JS 规则）。
#[napi]
pub fn apply_scope_conditions(rows: Vec<Value>, conditions: Vec<Value>) -> Vec<Value> {
  if has_const_false(&conditions) {
    return vec![];
  }
  rows
    .into_iter()
    .filter(|row| {
      conditions.iter().all(|item| {
        let field = item.get("field").and_then(|v| v.as_str()).unwrap_or("");
        match cond_kind(item) {
          "orgIn" => {
            let actual = js_string(row.get(field));
            item
              .get("values")
              .and_then(|v| v.as_array())
              .map(|values| values.iter().any(|v| v.as_str() == Some(actual.as_str())))
              .unwrap_or(false)
          }
          "ownerEq" | "tenantEq" => {
            let actual = js_string(row.get(field));
            let expected = js_string(item.get("value"));
            actual == expected
          }
          _ => true,
        }
      })
    })
    .collect()
}

/// restScopeQuery（scopeConditions.ts）：可序列化中间表示（constFalse 保留，其余原样透传，
/// 含 TS 里经 cast 透传的 tenantEq——行为保真优先于类型视界）
#[napi]
pub fn rest_scope_query(conditions: Vec<Value>) -> Vec<Value> {
  conditions
    .into_iter()
    .map(|item| {
      if cond_kind(&item) == "constFalse" {
        json!({ "kind": "constFalse" })
      } else {
        item
      }
    })
    .collect()
}
