import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, join } from "node:path";
import { StorageError, type ObjectStorage } from "./object-storage";

/** Filesystem driver; the default for single-node and development setups. */
export class LocalStorage implements ObjectStorage {
  readonly kind = "local";
  readonly location: string;

  constructor(private readonly root: string) {
    this.location = root;
  }

  async put(key: string, body: Buffer): Promise<void> {
    const path = this.resolve(key);
    try {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, body);
    } catch (error) {
      throw new StorageError("local", `failed to write '${key}'`, error);
    }
  }

  async get(key: string): Promise<Buffer> {
    try {
      return await readFile(this.resolve(key));
    } catch (error) {
      throw new StorageError("local", `failed to read '${key}'`, error);
    }
  }

  async remove(key: string): Promise<void> {
    try {
      await rm(this.resolve(key), { force: true });
    } catch (error) {
      throw new StorageError("local", `failed to remove '${key}'`, error);
    }
  }

  async check(): Promise<void> {
    try {
      await mkdir(this.root, { recursive: true });
      await access(this.root, constants.W_OK);
    } catch (error) {
      throw new StorageError("local", `attachment dir '${this.root}' is not writable`, error);
    }
  }

  private resolve(key: string): string {
    if (!key || key.startsWith("/") || key.includes("..")) {
      throw new StorageError("local", `invalid storage key '${key}'`);
    }
    return join(this.root, key);
  }
}
