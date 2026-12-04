import { StorageError } from "./storageErrors";
import type { ModelSwitchMode } from "./classroomApp";

export type StorageResult = { persistence: "temporary" | "persistent" };

/** Reusable boundary for sensitive values. Implementations must never persist plaintext. */
export interface SecureStorage {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<StorageResult>;
  delete(key: string): Promise<void>;
}

/** How the student signed in on the Authorization Page. */
export type LoginMethod = "nickname" | "google";

export function isLoginMethod(value: unknown): value is LoginMethod {
  return value === "nickname" || value === "google";
}

/**
 * The saved Classroom Connection. The identity fields come from the Student ID Token at connect time
 * and are only for display (ADR 0015). The Student ID Token itself and the refresh token are not saved.
 */
export type ClassroomConnection = {
  version: 2;
  apiKey: string;
  displayName?: string;
  className?: string;
  sessionName?: string;
  classSessionId?: number;
  loginMethod?: LoginMethod;
  /** Legacy v1 migration fields. New route preferences are stored separately. */
  mode?: ModelSwitchMode;
  clientModes?: { codex: ModelSwitchMode; claude: ModelSwitchMode };
};

export interface ConnectionStorage {
  getConnection(): Promise<ClassroomConnection | undefined>;
  setConnection(connection: ClassroomConnection, options?: { allowTemporary?: boolean }): Promise<StorageResult>;
  clearConnection(): Promise<void>;
}

/** One instance lives for one process; there is no disk fallback. */
export function createMemorySecureStorage(): SecureStorage {
  const values = new Map<string, string>();
  return {
    async get(key) { return values.get(key); },
    async set(key, value) {
      values.set(key, value);
      return { persistence: "temporary" };
    },
    async delete(key) { values.delete(key); },
  };
}

export const CONNECTION_KEY = "classroom-connection";

export function createConnectionStorage(storage: SecureStorage): ConnectionStorage {
  return {
    async getConnection() {
      const raw = await storage.get(CONNECTION_KEY);
      if (raw === undefined) return undefined;
      let value: unknown;
      try { value = JSON.parse(raw); } catch { throw new StorageError("unreadable"); }
      // The v1 format (Nickname Redeem) is replaced, not converted (ADR 0015): it means "not connected".
      if (isOldFormat(value)) {
        await storage.delete(CONNECTION_KEY);
        return undefined;
      }
      if (!isClassroomConnection(value)) throw new StorageError("unreadable");
      return value;
    },
    async setConnection(connection) {
      if (!isClassroomConnection(connection)) throw new StorageError("invalid");
      return storage.set(CONNECTION_KEY, JSON.stringify(connection));
    },
    async clearConnection() { await storage.delete(CONNECTION_KEY); },
  };
}

function isOldFormat(value: unknown): boolean {
  return Boolean(value) && typeof value === "object" && (value as { version?: unknown }).version === 1;
}

export function isClassroomConnection(value: unknown): value is ClassroomConnection {
  if (!value || typeof value !== "object") return false;
  const record = value as Partial<ClassroomConnection>;
  if (record.clientModes !== undefined && (!record.clientModes ||
    !["native", "classroom"].includes(record.clientModes.codex) ||
    !["native", "classroom"].includes(record.clientModes.claude))) return false;
  if (record.version !== 2 || typeof record.apiKey !== "string" || !record.apiKey ||
    (record.mode !== undefined && record.mode !== "native" && record.mode !== "classroom") ||
    (record.loginMethod !== undefined && !isLoginMethod(record.loginMethod)) ||
    (record.classSessionId !== undefined && !Number.isInteger(record.classSessionId))) return false;
  return (["displayName", "className", "sessionName"] as const).every(field => {
    const item = record[field];
    return item === undefined || typeof item === "string";
  });
}
