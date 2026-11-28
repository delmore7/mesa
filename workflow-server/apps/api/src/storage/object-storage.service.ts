import { Injectable, Logger, type OnModuleInit } from "@nestjs/common";
import { ConfigService } from "../config";
import { LocalStorage } from "./local-storage";
import { S3Storage } from "./s3-storage";
import type { ObjectStorage } from "./object-storage";

/**
 * Picks the attachment binary driver from configuration.
 *
 * `ATTACHMENT_STORAGE=local` (default) keeps the historical filesystem
 * behaviour; `ATTACHMENT_STORAGE=s3` targets any S3-compatible endpoint such
 * as Silo. The driver is resolved once and shared through DI.
 */
@Injectable()
export class ObjectStorageService implements OnModuleInit {
  private readonly logger = new Logger(ObjectStorageService.name);
  readonly storage: ObjectStorage;

  constructor(private readonly config: ConfigService) {
    this.storage =
      config.attachmentsStorage === "s3"
        ? new S3Storage({
            bucket: config.s3Bucket,
            endpoint: config.s3Endpoint,
            region: config.s3Region,
            accessKeyId: config.s3AccessKeyId,
            secretAccessKey: config.s3SecretAccessKey,
            sessionToken: config.s3SessionToken,
            forcePathStyle: config.s3ForcePathStyle,
            prefix: config.s3Prefix,
            createBucket: config.s3CreateBucket,
          })
        : new LocalStorage(config.attachmentsDir);
  }

  async onModuleInit(): Promise<void> {
    // A dead object store must not stop the API from booting: other endpoints
    // (approvals, timelines) do not depend on attachments. Surface the problem
    // in the log and in /readyz instead.
    try {
      await this.storage.check();
      this.logger.log(`attachment storage: ${this.storage.kind} (${this.storage.location})`);
    } catch (error) {
      this.logger.error(
        `attachment storage '${this.storage.kind}' unavailable: ${(error as Error).message}`,
      );
    }
  }
}
