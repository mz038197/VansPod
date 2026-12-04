import { type ClassroomConnection, type ConnectionStorage } from "./secureStorage";
import { StorageError } from "./storageErrors";
import type { ProtectedFiles } from "./windowsSecureStorage";

/**
 * The legacy extension saved its classroom connection as plaintext. VansPod does not convert it (ADR 0015):
 * startup removes the plaintext file, so no key stays readable on disk, and VansPod starts not connected.
 * The removal is shared by all reads and settles before later mutations.
 */
export function createMigratingConnectionStorage(storage: ConnectionStorage, filePath: string, files: ProtectedFiles): ConnectionStorage {
  let loaded: Promise<ClassroomConnection | undefined> | undefined;
  async function migrate(): Promise<ClassroomConnection | undefined> {
    try { return await storage.getConnection(); }
    catch (error) {
      if (!(error instanceof StorageError) || error.code !== "legacy") throw error;
    }
    try {
      await files.remove(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw new StorageError("legacy-cleanup-failed");
    }
    return undefined;
  }
  function initialize() {
    if (!loaded) {
      loaded = migrate();
      void loaded.catch(() => {});
    }
    return loaded;
  }
  return {
    async getConnection() {
      const connection = await initialize();
      return connection && structuredClone(connection);
    },
    async setConnection(connection, options) {
      await initialize().catch(() => {});
      const result = await storage.setConnection(connection, options);
      loaded = Promise.resolve(structuredClone(connection));
      return result;
    },
    async clearConnection() {
      await initialize().catch(() => {});
      await storage.clearConnection();
      loaded = Promise.resolve(undefined);
    },
  };
}
