export interface DirectoryRole {
  id: string;
  code: string;
  name: string;
  kind: "system" | "business";
}

export interface DirectoryOrgUnit {
  id: string;
  name: string;
  parentId: string | null;
  path: string | null;
}

export interface DirectoryOrgUnitNode extends DirectoryOrgUnit {
  children: DirectoryOrgUnitNode[];
}

export interface DirectoryUser {
  id: string;
  username: string | null;
  name: string;
  email: string | null;
  mobile: string | null;
  avatarUrl: string | null;
  status: "active" | "disabled";
  roleCodes: string[];
  roles: DirectoryRole[];
  orgUnits: DirectoryOrgUnit[];
  attributes: Record<string, unknown>;
}

export interface DirectoryProvider {
  getUser(tenantId: string, userId: string): Promise<DirectoryUser | null>;
  listUsersByIds(tenantId: string, userIds: string[]): Promise<DirectoryUser[]>;
  listUsersByRole(tenantId: string, roleCode: string): Promise<DirectoryUser[]>;
  listUsersByOrgUnit(
    tenantId: string,
    orgUnitId: string,
    includeChildren: boolean,
  ): Promise<DirectoryUser[]>;
  listRoles(tenantId: string): Promise<DirectoryRole[]>;
  listOrgUnits(tenantId: string): Promise<DirectoryOrgUnit[]>;
  listOrgUnitTree(tenantId: string): Promise<DirectoryOrgUnitNode[]>;
}

export interface DirectoryDictionaryItem {
  key: string;
  label: string;
  value: unknown;
  parentKey: string | null;
  sort: number;
  enabled: boolean;
}
