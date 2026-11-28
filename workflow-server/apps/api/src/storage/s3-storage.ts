import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { StorageError, type ObjectStorage } from "./object-storage";

export interface S3StorageOptions {
  bucket: string;
  endpoint?: string;
  region: string;
  /** When omitted the SDK default chain applies (env, profile, IAM role). */
  accessKeyId?: string;
  secretAccessKey?: string;
  sessionToken?: string;
  forcePathStyle: boolean;
  prefix?: string;
  /** Create the bucket on startup when it is missing (dev/local convenience). */
  createBucket: boolean;
}

/**
 * S3-compatible driver. Works against Silo (`pgsty/silo`), MinIO and AWS S3;
 * path-style addressing is the default because object stores other than AWS
 * usually do not provide wildcard DNS buckets.
 */
export class S3Storage implements ObjectStorage {
  readonly kind = "s3";
  readonly location: string;
  private readonly client: S3Client;
  private readonly prefix: string;

  constructor(private readonly options: S3StorageOptions) {
    this.prefix = (options.prefix ?? "").replace(/^\/+|\/+$/g, "");
    this.location = `${options.endpoint ?? "aws"} / ${options.bucket}${
      this.prefix ? ` / ${this.prefix}` : ""
    }`;
    this.client = new S3Client({
      region: options.region,
      forcePathStyle: options.forcePathStyle,
      ...(options.endpoint ? { endpoint: options.endpoint } : {}),
      ...(options.accessKeyId && options.secretAccessKey
        ? {
            credentials: {
              accessKeyId: options.accessKeyId,
              secretAccessKey: options.secretAccessKey,
              ...(options.sessionToken ? { sessionToken: options.sessionToken } : {}),
            },
          }
        : {}),
    });
  }

  async put(key: string, body: Buffer, mimeType: string): Promise<void> {
    try {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.options.bucket,
          Key: this.objectKey(key),
          Body: body,
          ContentType: mimeType,
          ContentLength: body.length,
        }),
      );
    } catch (error) {
      throw new StorageError("s3", `failed to write '${key}'`, error);
    }
  }

  async get(key: string): Promise<Buffer> {
    try {
      const result = await this.client.send(
        new GetObjectCommand({
          Bucket: this.options.bucket,
          Key: this.objectKey(key),
        }),
      );
      const body = result.Body;
      if (!body) throw new Error("empty response body");
      const bytes = await body.transformToByteArray();
      return Buffer.from(bytes);
    } catch (error) {
      const name = (error as { name?: string }).name;
      const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata
        ?.httpStatusCode;
      if (name === "NoSuchKey" || name === "NotFound" || status === 404) {
        throw new StorageError("s3", `object '${key}' is missing`, error);
      }
      throw new StorageError("s3", `failed to read '${key}'`, error);
    }
  }

  async remove(key: string): Promise<void> {
    try {
      await this.client.send(
        new DeleteObjectCommand({
          Bucket: this.options.bucket,
          Key: this.objectKey(key),
        }),
      );
    } catch (error) {
      throw new StorageError("s3", `failed to remove '${key}'`, error);
    }
  }

  async check(): Promise<void> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.options.bucket }));
    } catch (error) {
      const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata
        ?.httpStatusCode;
      if (status !== 404 || !this.options.createBucket) {
        throw new StorageError(
          "s3",
          `bucket '${this.options.bucket}' is not reachable at ${this.options.endpoint ?? "aws"}`,
          error,
        );
      }
      try {
        await this.client.send(new CreateBucketCommand({ Bucket: this.options.bucket }));
      } catch (createError) {
        throw new StorageError(
          "s3",
          `failed to create bucket '${this.options.bucket}'`,
          createError,
        );
      }
    }
  }

  private objectKey(key: string): string {
    if (!key || key.startsWith("/") || key.includes("..")) {
      throw new StorageError("s3", `invalid storage key '${key}'`);
    }
    return this.prefix ? `${this.prefix}/${key}` : key;
  }
}
