/**
 * PostgREST 查询对（`col=eq.x`）的最小序列化工具。
 *
 * 自 v0.2 起，数据链路交给 @refinedev/supabase（postgrest-js）自己拼查询，
 * 这里只服务于自研的 OpenAPI introspection 客户端与少量展示需求。
 */

export interface QueryPair {
  key: string;
  value: string;
}

export function renderPair(pair: QueryPair): string {
  return `${pair.key}=${pair.value}`;
}

export function renderQueryString(pairs: QueryPair[]): string {
  return pairs.map(renderPair).join("&");
}

/** 已解码的可读形式（展示用） */
export function renderReadableQuery(pairs: QueryPair[]): string {
  return pairs
    .map((pair) => {
      let value = pair.value;
      try {
        value = decodeURIComponent(pair.value);
      } catch {
        /* 保持原样 */
      }
      return `${pair.key}=${value}`;
    })
    .join("&");
}
