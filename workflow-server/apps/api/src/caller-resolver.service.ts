import { Injectable } from "@nestjs/common";
import { AccessService, type Caller } from "./access.service";
import { ApiError } from "./common/errors";
import { DirectoryService } from "./directory.service";

@Injectable()
export class CallerResolver {
  constructor(
    private readonly directory: DirectoryService,
    private readonly access: AccessService,
  ) {}

  async resolve(
    tenantId: string,
    subject: string,
    externalRoles: string[] = [],
  ): Promise<Caller> {
    const user =
      (await this.directory.getLocalUser(tenantId, subject)) ??
      (await this.directory.getUser(tenantId, subject));
    if (!user || user.status !== "active") {
      throw ApiError.unauthenticated("The token subject is not an active user in this tenant");
    }
    let loaded = await this.access.loadPermissions(tenantId, user.id);
    if (externalRoles.length > 0) {
      const external = await this.access.loadPermissionsForRoleCodes(tenantId, externalRoles);
      loaded = this.access.mergePermissions(loaded, external);
    }
    const { permissions, scopes } = loaded;
    return {
      subject: user.id,
      tenantId,
      user,
      permissions,
      scopes,
    };
  }
}
