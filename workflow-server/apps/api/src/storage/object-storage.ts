/**
 * Attachment binary storage adapter.
 *
 * The database only keeps attachment metadata; bytes live behind this
 * interface so a deployment can switch between the local filesystem and an
 * S3-compatible object store (Silo, MinIO, AWS S3, ...) without touching the
 * attachment service or the public contract.
 */
export interface ObjectStorage {
  /** Short driver name surfaced in admin/health output, e.g. `local` or `s3`. */
  readonly kind: string;
  /** Human readable location; never includes credentials. */
  readonly location: string;

  put(key: string, body: Buffer, mimeType: string): Promise<void>;
  get(key: string): Promise<Buffer>;
  remove(key: string): Promise<void>;
  /** Resolves when the backend is reachable and the target bucket/dir exists. */
  check(): Promise<void>;
}

export class StorageError extends Error {
  constructor(
    readonly kind: string,
    message: string,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = "StorageError";
  }
}
