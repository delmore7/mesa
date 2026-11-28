//! 生成内核下沉（deployment.md 核心层候选 1；TS 语义源：packages/core/src/grow/）。
//!
//! 纪律：TS 实现是语义源（确定性纯函数：同一份 schema 必然长出同一个 AppSpec 与指纹），
//! 本模块是它的原生镜像；`verify:native` 用同一语料逐例深度相等守护。
//!
//! 与 JS 的两个对齐要点：
//! 1. **JSON 键序**：指纹 = FNV-1a(JSON.stringify(稳定形状))——serde_json 开 `preserve_order`，
//!    且所有 json! 字面量按 TS 对象字面量的插入顺序书写；
//! 2. **localeCompare**：ICU zh-Hans-CN 实测「含汉字串排在纯拉丁之前」；本模块用
//!    「含汉字者在前 + 同类码点序」近似。已知边界：两个互不相同的纯汉字串之间，
//!    ICU 按拼音、本模块按码点，可能不同（真实域 group = ASCII schema 名 + "系统管理"，无此输入）。
use napi::Result;
use napi_derive::napi;
use serde_json::{json, Value};

const LIST_PREFERRED: [&str; 6] = ["company_name", "plant_name", "name", "title", "username", "watername"];
const FILTER_PREFERRED: [&str; 8] = [
  "plant_name",
  "company_name",
  "name",
  "title",
  "status",
  "data_status",
  "node_type",
  "water_type",
];

// ---------------------------------------------------------------- 小工具

fn s<'a>(v: &'a Value, k: &str) -> Option<&'a str> {
  v.get(k).and_then(|x| x.as_str())
}

fn bool_of(v: &Value, k: &str) -> bool {
  v.get(k).and_then(|x| x.as_bool()).unwrap_or(false)
}

fn arr_of<'a>(v: &'a Value, k: &str) -> &'a [Value] {
  v.get(k).and_then(|x| x.as_array()).map(|a| a.as_slice()).unwrap_or(&[])
}

fn push_pick(picked: &mut Vec<String>, name: Option<String>, limit: usize) {
  if let Some(n) = name {
    if !picked.contains(&n) && picked.len() < limit {
      picked.push(n);
    }
  }
}

/// hashText（grow/fingerprint.ts）：FNV-1a 32bit，按 UTF-16 码元（与 JS charCodeAt 同构）
pub(crate) fn hash_text_impl(input: &str) -> String {
  let mut hash: u32 = 0x811c_9dc5;
  for unit in input.encode_utf16() {
    hash ^= unit as u32;
    hash = hash.wrapping_mul(0x0100_0193);
  }
  format!("{:08x}", hash)
}

/// ICU zh-Hans-CN 的域内近似（见模块头注释）
fn locale_compare_zh(a: &str, b: &str) -> std::cmp::Ordering {
  let is_han = |c: char| ('\u{4E00}'..='\u{9FFF}').contains(&c) || ('\u{3400}'..='\u{4DBF}').contains(&c);
  let a_han = a.chars().any(is_han);
  let b_han = b.chars().any(is_han);
  match (a_han, b_han) {
    (true, false) => std::cmp::Ordering::Less,
    (false, true) => std::cmp::Ordering::Greater,
    _ => a.cmp(b),
  }
}

// ---------------------------------------------------------------- 启发式（resourceStore.ts 镜像）

/// 列表页展示列候选：主键 + 优先名列（columnNamesByPreference）
fn column_names_by_preference(columns: &[Value], preferred: &[&str]) -> Vec<String> {
  let mut result: Vec<String> = vec![];
  for column in columns {
    if bool_of(column, "primaryKey") {
      if let Some(name) = s(column, "name") {
        result.push(name.to_string());
      }
    }
  }
  for key in preferred {
    if columns.iter().any(|column| s(column, "name") == Some(*key)) {
      result.push((*key).to_string());
    }
  }
  result
}

/// autoListColumns：主键 + 优先列 + 若干普通列，最多 10 列（json 与超长文本除外）
fn auto_list_columns(table: &Value) -> Vec<String> {
  let columns = arr_of(table, "columns");
  let mut picked: Vec<String> = vec![];
  for key in column_names_by_preference(columns, &LIST_PREFERRED) {
    push_pick(&mut picked, Some(key), 10);
  }
  for column in columns {
    if s(column, "kind") == Some("json") {
      continue;
    }
    if let Some(max_length) = column.get("maxLength").and_then(|v| v.as_i64()) {
      if max_length > 500 {
        continue;
      }
    }
    push_pick(&mut picked, s(column, "name").map(String::from), 10);
  }
  picked
}

/// autoFilterColumns：优先名 → enum → boolean → date/datetime → string，最多 5 个
fn auto_filter_columns(table: &Value) -> Vec<String> {
  let columns = arr_of(table, "columns");
  let mut picked: Vec<String> = vec![];
  for key in FILTER_PREFERRED {
    if columns.iter().any(|column| s(column, "name") == Some(key)) {
      push_pick(&mut picked, Some(key.to_string()), 5);
    }
  }
  for column in columns {
    let has_enum = column.get("enumValues").and_then(|v| v.as_array()).map(|a| !a.is_empty()).unwrap_or(false);
    if has_enum {
      push_pick(&mut picked, s(column, "name").map(String::from), 5);
    }
  }
  for column in columns {
    if s(column, "kind") == Some("boolean") {
      push_pick(&mut picked, s(column, "name").map(String::from), 5);
    }
  }
  for column in columns {
    if matches!(s(column, "kind"), Some("datetime") | Some("date")) {
      push_pick(&mut picked, s(column, "name").map(String::from), 5);
    }
  }
  for column in columns {
    if s(column, "kind") == Some("string") {
      push_pick(&mut picked, s(column, "name").map(String::from), 5);
    }
  }
  picked
}

/// autoFormColumns：排除服务端自动生成列（有默认值的 datetime/integer/uuid），最多 40 个
fn auto_form_columns(table: &Value) -> Vec<String> {
  arr_of(table, "columns")
    .iter()
    .filter(|column| {
      let generated =
        bool_of(column, "hasDefault") && matches!(s(column, "kind"), Some("datetime") | Some("integer") | Some("uuid"));
      !generated
    })
    .filter_map(|column| s(column, "name").map(String::from))
    .take(40)
    .collect()
}

/// createDefaultConfig 中生成器消费的两个派生值：label（描述前 40 字符 || 表名）与 pageSize（20）
fn config_label_and_page_size(table: &Value) -> (String, i64) {
  let description = s(table, "description").unwrap_or("");
  let label = if description.is_empty() {
    s(table, "name").unwrap_or("").to_string()
  } else {
    description.chars().take(40).collect()
  };
  (label, 20)
}

/// filterOperatorFor：依据列语义推导默认筛选操作符
fn filter_operator_for(table: &Value, field: &str) -> &'static str {
  let Some(column) = arr_of(table, "columns").iter().find(|column| s(column, "name") == Some(field)) else {
    return "contains";
  };
  let has_enum = column.get("enumValues").and_then(|v| v.as_array()).map(|a| !a.is_empty()).unwrap_or(false);
  if has_enum {
    return "in";
  }
  match s(column, "kind") {
    Some("boolean") => "eq",
    Some("integer") | Some("number") => "gte",
    Some("date") | Some("datetime") => "between",
    _ => "contains",
  }
}

// ---------------------------------------------------------------- 指纹

/// fingerprintSchemas：只取影响生成结果的结构信息（**列投影收窄**：name/kind/writable/
/// primaryKey/columns 七字段，键序 = TS 对象字面量插入序），FNV-1a over JSON
#[napi]
pub fn fingerprint_schemas(schemas: Vec<Value>, data_source: String) -> String {
  let mut schemas_sorted = schemas;
  schemas_sorted.sort_by(|a, b| s(a, "name").unwrap_or("").cmp(s(b, "name").unwrap_or("")));
  let shape = json!({
    "dataSource": data_source,
    "schemas": schemas_sorted.iter().map(|schema| {
      let mut tables = schema.get("tables").cloned().unwrap_or_else(|| Value::Array(vec![]));
      if let Value::Array(items) = &mut tables {
        items.sort_by(|a, b| s(a, "name").unwrap_or("").cmp(s(b, "name").unwrap_or("")));
      }
      let table_values = match &tables {
        Value::Array(items) => items
          .iter()
          .map(|table| {
            json!({
              "name": s(table, "name").unwrap_or(""),
              "kind": table.get("kind").cloned().unwrap_or(Value::Null),
              "writable": bool_of(table, "writable"),
              "primaryKey": table.get("primaryKey").cloned().unwrap_or_else(|| Value::Array(vec![])),
              "columns": arr_of(table, "columns").iter().map(|column| {
                let fk = match column.get("foreignKey") {
                  Some(Value::Object(_)) => {
                    let fk_table = column.get("foreignKey").and_then(|v| s(v, "table")).unwrap_or("");
                    let fk_column = column.get("foreignKey").and_then(|v| s(v, "column")).unwrap_or("");
                    Value::String(format!("{}.{}", fk_table, fk_column))
                  }
                  _ => Value::Null,
                };
                json!({
                  "name": s(column, "name").unwrap_or(""),
                  "type": s(column, "pgType").unwrap_or(""),
                  "kind": s(column, "kind").unwrap_or(""),
                  "pk": bool_of(column, "primaryKey"),
                  "fk": fk,
                  "enum": column.get("enumValues").cloned().unwrap_or(Value::Null),
                  "required": bool_of(column, "required") && !bool_of(column, "hasDefault"),
                })
              }).collect::<Vec<_>>(),
            })
          })
          .collect::<Vec<_>>(),
        _ => vec![],
      };
      json!({
        "name": s(schema, "name").unwrap_or(""),
        "tables": table_values,
      })
    }).collect::<Vec<_>>(),
  });
  hash_text_impl(&serde_json::to_string(&shape).unwrap_or_default())
}

/// fingerprintPage：页面指纹（键序 = TS 对象字面量插入序）
#[napi]
pub fn fingerprint_page(page: Value) -> String {
  let shape = json!({
    "id": page.get("id").cloned().unwrap_or(Value::Null),
    "layout": page.get("layout").cloned().unwrap_or(Value::Null),
    "readOnly": page.get("readOnly").cloned().unwrap_or(Value::Null),
    "pageSize": page.get("pageSize").cloned().unwrap_or(Value::Null),
    "columns": page.get("columns").cloned().unwrap_or(Value::Null),
    "filters": page.get("filters").cloned().unwrap_or(Value::Null),
    "form": page.get("form").cloned().unwrap_or(Value::Null),
    "hidden": page.get("hidden").cloned().unwrap_or(Value::Null),
    "primaryKey": page.get("primaryKey").cloned().unwrap_or(Value::Null),
  });
  hash_text_impl(&serde_json::to_string(&shape).unwrap_or_default())
}

/// hashText（grow/fingerprint.ts）：FNV-1a 32bit（测试向量与 TS 逐例对齐用）
#[napi]
pub fn hash_text(input: String) -> String {
  hash_text_impl(&input)
}

// ---------------------------------------------------------------- 生长器

/// growPage：单表 → PageSpec（含 fingerprint；TS grow/generator.ts 同语义）
#[napi]
pub fn grow_page(table: Value, options: Value) -> Result<Value> {
  let table = &table;
  let data_source = s(&options, "dataSource").unwrap_or("default").to_string();
  // 目录快照/外部导入的元数据可能缺少 schema，这里兜底，避免长出 undefined 分组
  let schema_name = s(table, "schema")
    .map(String::from)
    .or_else(|| s(&options, "defaultSchema").map(String::from))
    .unwrap_or_else(|| "public".into());
  let table_name = s(table, "name").unwrap_or("").to_string();
  let resource = format!("{}.{}", schema_name, table_name);
  let read_only = options.get("readOnly").and_then(|v| v.as_bool()).unwrap_or(true);

  let (label, config_page_size) = config_label_and_page_size(table);
  let columns = auto_list_columns(table);
  let filters: Vec<Value> = auto_filter_columns(table)
    .iter()
    .map(|field| json!({ "field": field, "operator": filter_operator_for(table, field) }))
    .collect();
  let form = auto_form_columns(table);

  let kind = s(table, "kind").unwrap_or("");
  let primary_key: Vec<String> = arr_of(table, "primaryKey")
    .iter()
    .filter_map(|v| v.as_str().map(String::from))
    .collect();
  let has_enum_column = arr_of(table, "columns")
    .iter()
    .any(|c| c.get("enumValues").and_then(|v| v.as_array()).map(|a| !a.is_empty()).unwrap_or(false));
  let has_fk = arr_of(table, "columns").iter().any(|c| c.get("foreignKey").map(|v| !v.is_null()).unwrap_or(false));

  let mut notes: Vec<String> = vec![];
  if kind == "view" {
    notes.push("视图：只读列表，无详情/表单".into());
  }
  if primary_key.is_empty() && kind == "table" {
    notes.push("无主键：不支持按 id 定位详情".into());
  }
  if primary_key.len() > 1 {
    notes.push(format!("联合主键（{}）：详情走多列等值查询", primary_key.join("+")));
  }
  if has_enum_column {
    notes.push("含 enum 列：表单/筛选自动生成下拉".into());
  }
  if has_fk {
    notes.push("含外键：列表内可跳转到引用表".into());
  }

  let has_detail = kind != "view" && !primary_key.is_empty();
  let page_size = options.get("pageSize").and_then(|v| v.as_i64()).unwrap_or(config_page_size);
  let base = json!({
    "version": 1,
    "id": format!("page.{}.{}", schema_name, table_name),
    "kind": "resource",
    "title": label,
    "group": if schema_name == "public" { "系统管理".to_string() } else { schema_name.clone() },
    "dataSource": data_source,
    "resource": resource,
    "layout": if has_detail { "crud" } else { "list" },
    "primaryKey": primary_key,
    "readOnly": read_only,
    "pageSize": page_size,
    "columns": columns,
    "filters": filters,
    "form": if has_detail { Value::Array(form.into_iter().map(Value::String).collect()) } else { Value::Array(vec![]) },
    "hidden": Value::Array(vec![]),
    "notes": notes,
  });
  let fingerprint = fingerprint_page(base.clone());
  let mut page = base;
  if let Value::Object(map) = &mut page {
    // TS `schema: table.schema`：缺省时键缺席（undefined），不是 null——形状保真
    if let Some(schema_value) = table.get("schema") {
      map.insert("schema".into(), schema_value.clone());
    }
    map.insert("fingerprint".into(), Value::String(fingerprint));
  }
  Ok(page)
}

/// growApp：目录（soil）→ 应用（tree）。纯函数、确定性；grownAt 缺省取当前时间（不参与指纹）
#[napi]
pub fn grow_app(schemas: Vec<Value>, options: Value) -> Result<Value> {
  let data_source = s(&options, "dataSource").unwrap_or("default").to_string();
  let wanted: Option<Vec<String>> = options
    .get("schemas")
    .and_then(|v| v.as_array())
    .map(|items| items.iter().filter_map(|x| x.as_str().map(String::from)).collect());
  let mut excludes: Vec<regex::Regex> = vec![];
  if let Some(patterns) = options.get("exclude").and_then(|v| v.as_array()) {
    for pattern in patterns {
      let Some(pattern) = pattern.as_str() else { continue };
      let compiled =
        regex::Regex::new(pattern).map_err(|e| napi::Error::from_reason(format!("非法 exclude 正则：{}", e)))?;
      excludes.push(compiled);
    }
  }

  let selected: Vec<&Value> = schemas
    .iter()
    .filter(|schema| match &wanted {
      None => true,
      Some(wanted) => wanted.iter().any(|name| Some(name.as_str()) == s(schema, "name")),
    })
    .collect();

  let mut pages: Vec<Value> = vec![];
  for schema in &selected {
    for table in arr_of(schema, "tables") {
      let table_name = s(table, "name").unwrap_or("");
      if excludes.iter().any(|pattern| pattern.is_match(table_name)) {
        continue;
      }
      pages.push(grow_page(table.clone(), options.clone())?);
    }
  }
  pages.sort_by(|a, b| {
    let (ia, ib) = (s(a, "id").unwrap_or(""), s(b, "id").unwrap_or(""));
    locale_compare_zh(ia, ib)
  });

  let mut menus: Vec<Value> = vec![];
  for page in &pages {
    let group = s(page, "group").unwrap_or("");
    let page_id = s(page, "id").unwrap_or("").to_string();
    if let Some(menu) = menus
      .iter_mut()
      .find(|item| s(item, "group").unwrap_or("") == group)
    {
      if let Some(pages_list) = menu.get_mut("pages").and_then(|v| v.as_array_mut()) {
        pages_list.push(Value::String(page_id));
      }
    } else {
      menus.push(json!({ "group": group, "pages": [page_id] }));
    }
  }
  menus.sort_by(|a, b| locale_compare_zh(s(a, "group").unwrap_or(""), s(b, "group").unwrap_or("")));

  let mut notes: Vec<String> = vec![];
  let views = pages.iter().filter(|p| s(p, "layout") == Some("list")).count();
  let no_pk = pages.iter().filter(|p| arr_of(p, "primaryKey").is_empty()).count();
  let composite = pages.iter().filter(|p| arr_of(p, "primaryKey").len() > 1).count();
  if views > 0 {
    notes.push(format!("{} 个对象是只读列表（视图或无主键）", views));
  }
  if no_pk > 0 {
    notes.push(format!("{} 个对象无主键", no_pk));
  }
  if composite > 0 {
    notes.push(format!("{} 个对象是联合主键", composite));
  }

  let mut source_schemas: Vec<String> = selected
    .iter()
    .filter_map(|schema| s(schema, "name").map(String::from))
    .collect();
  source_schemas.sort();

  let grown_at = match s(&options, "grownAt") {
    Some(grown_at) => grown_at.to_string(),
    None => chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
  };

  Ok(json!({
    "version": 1,
    "source": {
      "dataSource": data_source,
      "schemas": source_schemas,
      "fingerprint": fingerprint_schemas(selected.iter().map(|s| (*s).clone()).collect(), data_source.clone()),
      "grownAt": grown_at,
    },
    "menus": menus,
    "pages": pages,
    "notes": notes,
  }))
}
