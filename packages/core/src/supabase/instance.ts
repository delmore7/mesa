/**
 * 平台单例：supabase 客户端 + DataProvider。
 */
import { createSupabaseDataProvider } from "./dataProvider.ts";

export { supabase, schemaClient, restBaseUrl } from "./client.ts";
export type { AnySupabaseClient } from "./client.ts";

export const dataProvider = createSupabaseDataProvider();
