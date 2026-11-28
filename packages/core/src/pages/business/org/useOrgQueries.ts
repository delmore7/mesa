/**
 * 组织数据取数：组织表（全量树）与关联用户表（按选中组织）。
 *
 * 拆成两个 hook 的原因：成员查询依赖"选中组织"，而选中组织来自树的状态，
 * 若合成一个 hook 会形成循环依赖（rows → state → members）。
 */
import { useQuery } from "@tanstack/react-query";

import { schemaClient } from "../../../supabase/client.ts";
import { errorMessage } from "../../../components/format.ts";

import { MEMBER_RESOURCE, ORG_RESOURCE, ORG_SCHEMA, type OrgRow } from "./model.ts";

export function useOrgsQuery(): ReturnType<typeof useQuery<OrgRow[]>> {
  return useQuery({
    queryKey: ["org-management", ORG_RESOURCE],
    queryFn: async () => {
      const { data, error } = await schemaClient(ORG_SCHEMA)
        .from("region_org")
        .select("*")
        .order("order_num", { ascending: true })
        .order("org_id", { ascending: true })
        .range(0, 999);
      if (error) throw new Error(errorMessage(error));
      return (data ?? []) as OrgRow[];
    },
  });
}

export function useMembersQuery(
  selectedId: number | undefined,
): ReturnType<typeof useQuery<Array<Record<string, unknown>>>> {
  return useQuery({
    queryKey: ["org-members", MEMBER_RESOURCE, selectedId],
    enabled: selectedId !== undefined,
    queryFn: async () => {
      const { data, error } = await schemaClient(ORG_SCHEMA)
        .from("region_user")
        .select("*")
        .eq("org_id", selectedId)
        .range(0, 199);
      if (error) throw new Error(errorMessage(error));
      return (data ?? []) as Array<Record<string, unknown>>;
    },
  });
}
