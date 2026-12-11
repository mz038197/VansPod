import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it, mock } from "node:test";
import { localToolApprovalBodyResponse, renderPage, renderRemoteAgentPage } from "../page";
import { createPersistentConnectionStorage } from "../platformStorage";
import { createConnectionStorage, createMemorySecureStorage, type ConnectionStorage } from "../secureStorage";
import { createRouteFiles, type CodexRouteOptions } from "../routeFiles";
import type { AdapterSettingsStorage } from "../adapterSettings";
import type { ClientRouteSettingsStorage } from "../clientRoutes";
import type { ClientRouteRuntime, ClientRouteStart } from "../clientRouteRuntime";
import type { VsCodeRouteSettings } from "../vsCodeRouteSettings";
import { sendRouter } from "../modelProxy";
import type { CommandResult } from "../commandRunner";
import { fixture, withFakeRouter } from "./fakeRouter";
import { ClassroomKeyRejectedError } from "../classroomKeyRejection";
import { createDeviceConnection, type DeviceConnection } from "../deviceConnection";
import { withFakeRelay } from "./fakeRelay";
import { createApprovalQueue, type ApprovalQueue } from "../localToolApproval";
import { createLocalTools, findGitBash } from "../localTools";
import { createRemoteAgentLog, type RemoteAgentLog } from "../remoteAgentLog";
import { SYSTEM, withProject } from "./localDevice";
import {
  ClassroomApp,
  type EnvironmentInstallLog,
  type EnvironmentInstallReport,
  type EnvironmentPreparationReport,
  type EnvironmentInstallResult,
  type EnvironmentToolId,
  type ToolReadiness,
  type UpstreamSend,
} from "../classroomApp";

type ModelOptions = {
  ids: string[];
  codexModel: string;
  claudeModel: string;
  proxyBaseUrl: string;
  clients?: { codex: boolean; claude: boolean };
  updateClient?: "codex" | "claude";
};

const KEY = "vcr_sk_nick";
const PROXY = "http://127.0.0.1:47821";

function persistentStorageFake(): ConnectionStorage {
  const records = createConnectionStorage(createMemorySecureStorage());
  return {
    getConnection: () => records.getConnection(),
    clearConnection: () => records.clearConnection(),
    async setConnection(connection) {
      await records.setConnection(connection);
      return { persistence: "persistent" };
    },
  };
}

it("a committed replacement keeps the new identity and key when Native route restoration fails", async () => {
  const disk = persistentStorageFake();
  await disk.setConnection({ version: 2, apiKey: "old-key", displayName: "Old student", className: "Old", loginMethod: "nickname", mode: "native" });
  let failRoutes = false;
  const h = harness(undefined, {
    storage: createPersistentConnectionStorage(disk),
    async setModelOptions() { if (failRoutes) throw new Error(`route failed ${KEY}`); },
  });
  await h.app.start();
  await h.app.setSwitch("classroom");
  failRoutes = true;
  await assert.doesNotReject(connect(h.app, "New student"));
  assert.equal(h.app.view().classLabel, "Demo · Week 1");
  assert.equal(h.app.view().displayName, "New student");
  assert.equal(h.app.view().mode, "native");
  assert.equal(h.app.view().catalog, undefined);
  assert.match(h.app.view().notice ?? "", /模型設定/);
  assert.doesNotMatch(renderPage(h.app.view()), /old-key|vcr_sk_nick/);
  await h.app.copyKey();
  assert.equal(h.clipboard(), KEY);
  await h.app.forward({ client: "codex", model: "later" });
  assert.equal(h.sent()[0]?.target, "chatgpt");
  await assert.rejects(h.app.forward({ client: "copilot", model: "later" }), /沒有上課模型/);
  const restarted = harness(undefined, { storage: createPersistentConnectionStorage(disk) });
  await restarted.app.start();
  assert.equal(restarted.app.view().displayName, "New student");
  await restarted.app.copyKey();
  assert.equal(restarted.clipboard(), KEY);
});

it("a new session stays safely Native when publishing its Classroom model options fails", async () => {
  const disk = persistentStorageFake();
  await disk.setConnection({ version: 2, apiKey: "old-key", className: "Old", mode: "native" });
  let failPublish = false;
  const h = harness(undefined, {
    storage: createPersistentConnectionStorage(disk),
    async setModelOptions(value) { if (failPublish && value) throw new Error(KEY); },
  });
  await h.app.start();
  await h.app.setSwitch("classroom");
  failPublish = true;
  await assert.doesNotReject(connect(h.app, "New student"));
  assert.equal(h.app.view().classLabel, "Demo · Week 1");
  assert.equal(h.app.view().displayName, "New student");
  assert.equal(h.app.view().mode, "native");
  assert.match(h.app.view().notice ?? "", /模型設定/);
  assert.doesNotMatch(renderPage(h.app.view()), /old-key|vcr_sk_nick/);
  await h.app.forward({ client: "codex", model: "later" });
  assert.equal(h.sent()[0]?.target, "chatgpt");
  await assert.rejects(h.app.forward({ client: "copilot", model: "later" }), /沒有上課模型/);
  await h.app.copyKey();
  assert.equal(h.clipboard(), KEY);
});

it("clear during startup waits for restoration and leaves both memory and persistent storage empty", async () => {
  const disk = persistentStorageFake();
  await disk.setConnection({ version: 2, apiKey: "old-key", className: "Old", mode: "native" });
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const h = harness(undefined, { storage: {
    async getConnection() {
      const snapshot = await disk.getConnection();
      entered();
      await gate;
      return snapshot;
    },
    setConnection: connection => disk.setConnection(connection),
    clearConnection: () => disk.clearConnection(),
  } });
  const start = h.app.start();
  await started;
  const clear = h.app.clearConnection();
  release();
  await Promise.all([start, clear]);
  assert.equal(h.app.view().connected, false);
  assert.equal(await disk.getConnection(), undefined);
  await h.app.start();
  assert.equal(h.app.view().connected, false);
});

it("a request arriving during replacement is validated against the new allowlist", async () => {
  const disk = persistentStorageFake();
  await disk.setConnection({ version: 2, apiKey: "old-key", className: "Old", mode: "native" });
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const h = harness(undefined, {
    storage: {
      getConnection: () => disk.getConnection(),
      clearConnection: () => disk.clearConnection(),
      async setConnection(connection) {
        const result = await disk.setConnection(connection);
        if (connection.apiKey === KEY) { entered(); await gate; }
        return result;
      },
    },
    sessionModels: async key => key === KEY ? ["new-only-model"] : ["old-only-model"],
  });
  await h.app.start();
  await h.app.setSwitch("classroom");
  const redeem = connect(h.app, "New student");
  await started;
  const forward = h.app.forward({ client: "codex", model: "old-only-model" });
  release();
  await redeem;
  await assert.rejects(forward, /old-only-model.*不在課堂允許清單/);
  assert.deepEqual(h.sent(), []);
});

it("an in-flight Router response does not block clear or authorize later requests", async () => {
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const sending = new Promise<void>(resolve => { entered = resolve; });
  const h = harness(undefined, { send: async () => { entered(); await gate; } });
  await connect(h.app, "New student");
  await h.app.start();
  await h.app.setSwitch("classroom");
  const forward = h.app.forward({ client: "codex", model: "later" });
  await sending;
  const clear = h.app.clearConnection();
  try {
    assert.equal(await Promise.race([clear.then(() => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), 100))]), true);
    await assert.rejects(h.app.forward({ client: "copilot", model: "later" }), /沒有上課模型/);
  } finally {
    release();
    await Promise.all([forward, clear]);
  }
  assert.equal(h.sent().length, 1);
});

it("clear requested during a redeem runs after its commit and cannot leave a resurrected class", async () => {
  const memory = createConnectionStorage(createMemorySecureStorage());
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const h = harness(undefined, { storage: {
    getConnection: () => memory.getConnection(),
    clearConnection: () => memory.clearConnection(),
    async setConnection(connection) {
      entered();
      await gate;
      return memory.setConnection(connection);
    },
  } });
  const redeem = connect(h.app, "New student");
  await started;
  const clear = h.app.clearConnection();
  release();
  await Promise.all([redeem, clear]);
  assert.equal(h.app.view().connected, false);
  assert.equal(h.app.view().mode, "native");
  assert.equal(await memory.getConnection(), undefined);
});

it("committed replacement never reuses the old allowlist or catalog while the new Router is offline", async () => {
  const disk = persistentStorageFake();
  await disk.setConnection({ version: 2, apiKey: "old-key", className: "Old", mode: "native" });
  const h = harness(undefined, {
    storage: createPersistentConnectionStorage(disk),
    sessionModels: async key => {
      if (key === KEY) throw new Error("offline");
      return ["old-only-model"];
    },
    catalogFetch: async key => {
      if (key === KEY) throw new Error("offline");
      return { course_catalog_yaml: REMOTE_YAML };
    },
  });
  await h.app.start();
  await h.app.setSwitch("classroom");
  await connect(h.app, "New student");
  assert.equal(h.app.view().classLabel, "Demo · Week 1");
  assert.equal(h.app.view().mode, "native");
  assert.equal(h.app.view().catalog, undefined);
  await assert.rejects(h.app.forward({ client: "copilot", model: "old-only-model" }), /沒有上課模型/);
  assert.equal(h.sent().length, 0);
  const restarted = harness(undefined, { storage: createPersistentConnectionStorage(disk) });
  await restarted.app.start();
  assert.equal(restarted.app.view().displayName, "New student");
  await restarted.app.copyKey();
  assert.equal(restarted.clipboard(), KEY);
});

it("refuses a session replacement when saving and deleting fail, keeping the usable class", async () => {
  const disk = persistentStorageFake();
  const old = { version: 2 as const, apiKey: "old-key", displayName: "Old student", className: "Old", sessionName: "Lesson", loginMethod: "nickname" as const, mode: "native" as const };
  await disk.setConnection(old);
  let refuseWrites = false;
  const storage = createPersistentConnectionStorage({
    getConnection: () => disk.getConnection(),
    async setConnection(connection) {
      if (refuseWrites) throw new Error(KEY);
      return disk.setConnection(connection);
    },
    async clearConnection() { throw new Error("old-key"); },
  });
  const h = harness(undefined, { storage });
  await h.app.start();
  await h.app.setSwitch("classroom");
  refuseWrites = true;
  const previous = h.app.view();
  await connect(h.app, "New student");
  assert.equal(h.app.view().classLabel, previous.classLabel);
  assert.equal(h.app.view().displayName, previous.displayName);
  assert.deepEqual(h.app.view().catalog, previous.catalog);
  assert.equal(h.app.view().mode, previous.mode);
  assert.match(h.app.view().notice ?? "", /換堂|連線/);
  assert.doesNotMatch(renderPage(h.app.view()), /old-key|vcr_sk_nick/);
  await h.app.copyKey();
  assert.equal(h.clipboard(), "old-key");
  await h.app.forward({ client: "codex", model: "later" });
  assert.deepEqual(h.sent(), [{ client: "codex", target: "router", model: "later", apiKey: "old-key", adapter: "responses" }]);
  assert.deepEqual(await disk.getConnection(), { ...old, mode: "classroom", clientModes: { codex: "classroom", claude: "classroom" } });
});

it("replacement can be temporary only after persistent clearing, and restart never returns to the old class", async () => {
  const disk = persistentStorageFake();
  await disk.setConnection({ version: 2, apiKey: "old-key", displayName: "Old student", className: "Old", loginMethod: "nickname", mode: "native" });
  const storage = createPersistentConnectionStorage({
    getConnection: () => disk.getConnection(),
    async setConnection() { throw new Error("secure storage unavailable"); },
    clearConnection: () => disk.clearConnection(),
  });
  const h = harness(undefined, { storage });
  await h.app.start();
  await connect(h.app, "New student");
  assert.equal(h.app.view().classLabel, "Demo · Week 1");
  await h.app.copyKey();
  assert.equal(h.clipboard(), KEY);
  await h.app.setSwitch("classroom");
  await h.app.forward({ client: "codex", model: "later" });
  assert.equal(h.sent()[0]?.apiKey, KEY);
  assert.equal(await disk.getConnection(), undefined);
  const restarted = harness(undefined, { storage: createPersistentConnectionStorage(disk) });
  await restarted.app.start();
  assert.equal(restarted.app.view().connected, false);
  assert.equal(restarted.app.view().canCopyKey, false);
});

it("an unreadable stored connection cannot be displaced by a failed redeem commit", async () => {
  let retained = true;
  const persistent: ConnectionStorage = {
    async getConnection() { throw new Error("ciphertext cannot decrypt"); },
    async setConnection() { throw new Error(KEY); },
    async clearConnection() { if (retained) throw new Error(KEY); },
  };
  const h = harness(undefined, { storage: createPersistentConnectionStorage(persistent) });
  await h.app.start();
  await connect(h.app, "New student");
  assert.equal(h.app.view().connected, false);
  assert.equal(h.app.view().canCopyKey, false);
  assert.match(h.app.view().notice ?? "", /換堂未完成/);
  assert.equal(h.modelKeys.length, 0);
  assert.doesNotMatch(renderPage(h.app.view()), /vcr_sk_nick/);
  retained = false;
  await connect(h.app, "New student");
  assert.equal(h.app.view().connected, true);
});

it("temporary connections retain the whole record only in the current process storage", async () => {
  const storage = createConnectionStorage(createMemorySecureStorage());
  const connection = { version: 2 as const, apiKey: KEY, displayName: "Student", className: "Demo", sessionName: "Week 1", loginMethod: "nickname" as const, mode: "native" as const };
  assert.deepEqual(await storage.setConnection(connection), { persistence: "temporary" });
  assert.deepEqual(await storage.getConnection(), connection);
  assert.equal(await createConnectionStorage(createMemorySecureStorage()).getConnection(), undefined);
  await storage.clearConnection();
  assert.equal(await storage.getConnection(), undefined);
});

const REMOTE_YAML = `
actions:
  - id: demo
    title: 安裝 demo
    kind: package
    description: 從課堂清單安裝
    command: uv add demo
snippets:
  - id: stub
    title: 骨架
    paste_hint: main.py
    body: "print(1)\\n"
`;

const AUTHORIZE_URL = "https://router.test/oauth/authorize";

type SignInControl = { name: string; opened: string[] };
const signIns = new WeakMap<ClassroomApp, SignInControl>();

function fakeIdToken(claims: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "RS256", typ: "JWT" })}.${part(claims)}.not-a-real-signature`;
}

/** The student presses 連線, signs in on the Authorization Page as `name`, and the browser comes back. */
async function connect(app: ClassroomApp, name = "Ada"): Promise<void> {
  const control = signIns.get(app);
  if (!control) throw new Error("connect needs a harness app");
  control.name = name;
  await app.startConnection();
  const state = new URL(control.opened.at(-1)!).searchParams.get("state") ?? "";
  await app.finishConnection({ code: "auth-code", state });
}

function harness(
  session?: { class_name?: string; name?: string },
  options?: {
    detectClient?: (client: "codex" | "claude" | "vsCodeChat") => Promise<boolean>;
    adapterSettings?: AdapterSettingsStorage;
    clientRouteSettings?: ClientRouteSettingsStorage;
    clientRouteRuntime?: ClientRouteRuntime;
    storage?: ConnectionStorage;
    send?: (upstream: UpstreamSend) => Promise<{ ok: boolean } | void>;
    exchangeError?: Error;
    loginMethod?: "nickname" | "google";
    catalogYaml?: unknown;
    catalogBody?: { course_catalog_yaml?: unknown };
    catalogError?: Error;
    catalogFetch?: (key: string) => Promise<{ course_catalog_yaml?: unknown }>;
    files?: Record<string, string | undefined>;
    run?: (cwd: string, command: string, onOutput?: (output: string) => void, signal?: AbortSignal) => Promise<string | CommandResult>;
    runExitCode?: number;
    write?: (path: string, contents: string) => Promise<void>;
    sessionModels?: (apiKey: string) => Promise<string[] | Array<Record<string, unknown>>>;
    codex?: Record<string, unknown>;
    claudeTerminal?: Record<string, unknown>;
    vsCode?: Record<string, unknown>;
    probe?: (tool: EnvironmentToolId) => Promise<ToolReadiness>;
    install?: (
      tool: EnvironmentToolId,
      signal?: AbortSignal,
      onProgress?: (progress: EnvironmentInstallReport) => void,
      onPreparation?: (progress: EnvironmentPreparationReport) => void,
    ) => Promise<EnvironmentInstallResult>;
    startLog?: () => Promise<EnvironmentInstallLog>;
    providers?: Array<Record<string, unknown>>;
    setModelOptions?: (value: ModelOptions | null) => Promise<void>;
    vsCodeRouteSettings?: VsCodeRouteSettings;
    setClaudeCodeRoute?: (classroom: boolean, proxyBaseUrl: string, model?: string) => Promise<void>;
    migrateLegacyState?: (proxyBaseUrl: string, clients?: { codex: boolean; claude: boolean; vsCodeChat: boolean }) => Promise<void>;
    device?: DeviceConnection;
    approvals?: ApprovalQueue;
    remoteAgentLog?: RemoteAgentLog;
  },
) {
  const tokenCalls: { code: string; code_verifier: string; redirect_uri: string }[] = [];
  const opened: string[] = [];
  const control: SignInControl = { name: "Ada", opened };
  const catalogKeys: string[] = [];
  const fileReads: string[] = [];
  const runCalls: { cwd: string; command: string }[] = [];
  const probeCalls: EnvironmentToolId[] = [];
  const installCalls: EnvironmentToolId[] = [];
  const environmentLog: string[] = [];
  const openedLogFolders: string[] = [];
  const openedVsCode: Array<string | undefined> = [];
  const modelKeys: string[] = [];
  let providers = structuredClone(options?.providers ?? []);
  const copilotWrites: { providers: Array<Record<string, unknown>> }[] = [];
  const proxyReceived: string[] = [];
  const sent: UpstreamSend[] = [];
  const storage = options?.storage ?? createConnectionStorage(createMemorySecureStorage());
  let clipboard = "";
  let clipboardWrites = 0;
  let clipboardError: Error | undefined;
  let stops = 0;
  let proxyStops = 0;
  let proxyStarts = 0;
  const docs = {
    codex: { ...(options?.codex ?? {}) },
    claudeTerminal: { ...(options?.claudeTerminal ?? {}) },
    vsCode: { ...(options?.vsCode ?? {}) },
  };
  const routeWrites = { codex: 0, claudeTerminal: 0, vsCode: 0 };
  let codexRouteBackup: { url?: unknown } | undefined;
  let claudeRouteBackup: { terminal?: unknown; vscode?: unknown } | undefined;
  let modelOptions: ModelOptions | null = null;
  const resolvedSession = session ?? { class_name: "Demo", name: "Week 1" };
  const app = new ClassroomApp({
    detectClient: options?.detectClient,
    adapterSettings: options?.adapterSettings,
    clientRouteSettings: options?.clientRouteSettings,
    clientRouteRuntime: options?.clientRouteRuntime,
    vsCodeRouteSettings: options?.vsCodeRouteSettings,
    router: {
      authorizeUrl: AUTHORIZE_URL,
      async exchangeCode(body) {
        tokenCalls.push(body);
        if (options?.exchangeError) throw options.exchangeError;
        return {
          access_token: KEY,
          token_type: "Bearer",
          expires_in: 3600,
          scope: "openid classroom",
          refresh_token: "refresh-secret",
          id_token: fakeIdToken({
            iss: "https://router.test", aud: "vanspod", sub: "42",
            name: control.name,
            class_id: 7, class_name: resolvedSession.class_name, class_session_id: 99, session_name: resolvedSession.name,
            login_method: options?.loginMethod ?? "nickname",
          }),
        };
      },
      async fetchSessionModels(apiKey: string) {
        modelKeys.push(apiKey);
        if (options?.sessionModels) {
          return options.sessionModels(apiKey);
        }
        return ["second-looking-but-first", "later"];
      },
    },
    catalog: {
      async fetchCourseCatalog(apiKey) {
        catalogKeys.push(apiKey);
        if (options?.catalogFetch) return options.catalogFetch(apiKey);
        if (options?.catalogError) {
          throw options.catalogError;
        }
        if (options?.catalogBody) {
          return options.catalogBody;
        }
        return {
          course_catalog_yaml:
            options?.catalogYaml === undefined
              ? REMOTE_YAML
              : options.catalogYaml,
        };
      },
    },
    projectFiles: {
      async readClassroomInstalls(folder) {
        fileReads.push(folder);
        return options?.files?.[folder];
      },
    },
    clipboard: {
      async write(text: string) {
        if (clipboardError) {
          throw clipboardError;
        }
        clipboard = text;
        clipboardWrites += 1;
      },
    },
    storage,
    commands: {
      async run(cwd, command, onOutput, signal) {
        runCalls.push({ cwd, command });
        if (options?.run) {
          const result = await options.run(cwd, command, onOutput, signal);
          return typeof result === "string" ? { output: result, exitCode: options.runExitCode ?? 0 } : result;
        }
        return { output: "ok", exitCode: options?.runExitCode ?? 0 };
      },
    },
    files: {
      async write(path, contents) {
        await options?.write?.(path, contents);
      },
    },
    environment: {
      async probe(tool) {
        probeCalls.push(tool);
        if (options?.probe) {
          return options.probe(tool);
        }
        return { readiness: "missing", reason: `找不到 ${tool}` };
      },
      async install(tool, signal, onProgress, onPreparation) {
        installCalls.push(tool);
        environmentLog.push(`install ${tool}`);
        if (options?.install) {
          return options.install(tool, signal, onProgress, onPreparation);
        }
        return { exitCode: 0, output: "" };
      },
      async startLog() {
        if (options?.startLog) return options.startLog();
        environmentLog.push("start");
        return {
          folder: "C:\\VansPod\\InstallLogs\\2026-10-20_100000",
          async verified(tool, readiness) { environmentLog.push(`verified ${tool} ${readiness.readiness}`); },
          async finish(summary) { environmentLog.push(`finish ${summary}`); },
        };
      },
      async openLogFolder(folder) {
        openedLogFolders.push(folder);
      },
      async openVsCode(folder) {
        openedVsCode.push(folder);
      },
    },
    stopProcess() {
      stops += 1;
    },
    proxyBaseUrl: PROXY,
    routes: {
      async migrateLegacyState(proxyBaseUrl, clients) { await options?.migrateLegacyState?.(proxyBaseUrl, clients); },
      async setClaudeCodeRoute(classroom, proxyBaseUrl, model) {
        await options?.setClaudeCodeRoute?.(classroom, proxyBaseUrl, model);
        if (classroom) {
          claudeRouteBackup ??= { terminal: docs.claudeTerminal.ANTHROPIC_BASE_URL, vscode: undefined };
          docs.claudeTerminal.ANTHROPIC_BASE_URL = proxyBaseUrl;
          routeWrites.claudeTerminal += 1;
        } else if (docs.claudeTerminal.ANTHROPIC_BASE_URL === proxyBaseUrl) {
          if (claudeRouteBackup?.terminal !== undefined) docs.claudeTerminal.ANTHROPIC_BASE_URL = claudeRouteBackup.terminal;
          else delete docs.claudeTerminal.ANTHROPIC_BASE_URL;
          routeWrites.claudeTerminal += 1;
          claudeRouteBackup = undefined;
        }
      },
      async setCodexRoute(routeOptions: CodexRouteOptions) {
        const classroom = routeOptions.mode === "classroom";
        const proxyBaseUrl = routeOptions.proxyBaseUrl;
        modelOptions = routeOptions.mode === "classroom" ? {
          ids: [...routeOptions.ids],
          codexModel: routeOptions.selectedModel,
          claudeModel: routeOptions.selectedModel,
          proxyBaseUrl: routeOptions.proxyBaseUrl,
          clients: { codex: true, claude: false },
          updateClient: "codex",
        } : null;
        await options?.setModelOptions?.(modelOptions);
        const current = docs.codex.openai_base_url;
        const managed = current === proxyBaseUrl || current === `${proxyBaseUrl}/v1`;
        if (classroom) {
          codexRouteBackup ??= { url: managed ? undefined : current };
          docs.codex.openai_base_url = `${proxyBaseUrl}/v1`;
        } else {
          if (!codexRouteBackup && !managed) return;
          if (codexRouteBackup?.url !== undefined) docs.codex.openai_base_url = codexRouteBackup.url;
          else delete docs.codex.openai_base_url;
          codexRouteBackup = undefined;
        }
        routeWrites.codex += 1;
      },
    },
    copilot: {
      async read() {
        return { providers: structuredClone(providers) };
      },
      async write(doc) {
        copilotWrites.push(structuredClone(doc));
        providers = structuredClone(doc.providers);
      },
    },
    proxy: {
      start() {
        proxyStarts += 1;
      },
      stop() {
        proxyStops += 1;
      },
      async receive(request) {
        proxyReceived.push(request.provider);
      },
    },
    async send(upstream) {
      sent.push({ ...upstream });
      return await options?.send?.(upstream) ?? { ok: true };
    },
    openBrowser(url) { opened.push(url); },
    device: options?.device,
    approvals: options?.approvals,
    remoteAgentLog: options?.remoteAgentLog,
  });
  signIns.set(app, control);
  return {
    app,
    tokenCalls,
    opened,
    modelKeys,
    clipboard: () => clipboard,
    clipboardWrites: () => clipboardWrites,
    storedKey: async () => (await storage.getConnection())?.apiKey,
    storedConnection: () => storage.getConnection(),
    stops: () => stops,
    proxyStops: () => proxyStops,
    proxyStarts: () => proxyStarts,
    docs,
    routeWrites,
    modelOptions: () => modelOptions,
    catalogKeys,
    fileReads,
    copilotWrites: () => copilotWrites,
    copilotProviders: () => structuredClone(providers),
    proxyReceived: () => [...proxyReceived],
    sent: () => sent.map((item) => ({ ...item })),
    runCalls,
    probeCalls,
    installCalls,
    environmentLog,
    openedLogFolders,
    openedVsCode,
    failClipboard(error: Error) {
      clipboardError = error;
    },
  };
}

describe("copy lesson snippets", () => {
  it("copies the complete selected snippet including lines beyond the visible region", async () => {
    const body = Array.from({ length: 50 }, (_,index) => `print('第 ${index + 1} 行')`).join("\n") + "\n";
    const { app, clipboard, clipboardWrites } = harness(undefined, {
      catalogYaml: `actions: []\nsnippets:\n  - id: full\n    title: 完整程式\n    body: ${JSON.stringify(body)}\n  - id: other\n    title: 其他片段\n    body: other\n`,
    });
    await connect(app, "Ada");
    assert.equal(await app.copySnippet("full"), true);
    assert.equal(clipboard(), body);
    assert.equal(clipboardWrites(), 1);
    assert.equal(await app.copySnippet("missing"), false);
    assert.equal(clipboardWrites(), 1);
  });

  it("reports a clipboard failure without changing the snippet", async () => {
    const { app, failClipboard } = harness();
    await connect(app, "Ada");
    failClipboard(new Error("clipboard unavailable"));
    assert.equal(await app.copySnippet("stub"), false);
    assert.equal(app.view().catalog?.snippets?.[0].body, "print(1)\n");
    assert.deepEqual(app.view().copiedSnippetIds, []);
  });

  it("remembers copied snippets until the teacher changes their body", async () => {
    let yaml = "actions: []\nsnippets:\n  - id: a\n    title: A\n    body: one\n  - id: b\n    title: B\n    body: two\n";
    const { app } = harness(undefined, {
      get catalogYaml() {
        return yaml;
      },
    });
    await connect(app, "Ada");
    assert.deepEqual(app.view().copiedSnippetIds, []);
    assert.equal(await app.copySnippet("a"), true);
    assert.equal(await app.copySnippet("missing"), false);
    assert.deepEqual(app.view().copiedSnippetIds, ["a"]);
    yaml = "actions: []\nsnippets:\n  - id: a\n    title: A\n    body: changed\n  - id: b\n    title: B\n    body: two\n";
    await app.reloadCatalog();
    assert.deepEqual(app.view().copiedSnippetIds, []);
  });
});

it("adapter selections default to Responses, remain independent, and survive redeem, clear, and restart", async () => {
  let saved: { codex: "chat" | "responses"; claude: "chat" | "responses" | "messages" } = { codex: "responses", claude: "responses" };
  const adapterSettings: AdapterSettingsStorage = { async load() { return { ...saved }; }, async save(next) { saved = { ...next }; } };
  const h = harness(undefined, { adapterSettings });
  await h.app.start();
  assert.deepEqual(h.app.view().adapters, { codex: "responses", claude: "responses" });
  await connect(h.app, "Student"); await h.app.setSwitch("classroom");
  await h.app.setAdapter("codex", "chat"); await h.app.setAdapter("claude", "messages");
  await h.app.forward({ client: "codex", model: "later" }); await h.app.forward({ client: "claude", model: "later" });
  assert.equal(h.sent()[0].adapter, "chat"); assert.equal(h.sent()[1].adapter, "messages");
  await h.app.setSwitch("native"); await h.app.forward({ client: "codex", model: "personal" });
  assert.equal(h.sent()[2].adapter, undefined);
  await h.app.clearConnection(); await connect(h.app, "Next");
  const restarted = harness(undefined, { adapterSettings }); await restarted.app.start();
  assert.deepEqual(restarted.app.view().adapters, { codex: "chat", claude: "messages" });
  await assert.rejects(restarted.app.setAdapter("codex", "messages"), /Codex/);
});

it("publishes independent Client Route defaults without changing legacy routing state", () => {
  const { app } = harness();
  assert.deepEqual(app.view().clientRoutes, {
    codex: { id: "codex", mode: "native", adapter: "responses", health: "gray", restart: "ready" },
    claudeCode: { id: "claudeCode", mode: "native", adapter: "responses", health: "gray", restart: "ready" },
    vsCodeChat: { id: "vsCodeChat", mode: "native", adapter: "responses", health: "gray", restart: "ready" },
  });
  assert.deepEqual(app.view().clientModes, { codex: "native", claude: "native" });
});

it("does not copy a legacy combined Classroom mode into the separated Client Routes", async () => {
  const storage = createConnectionStorage(createMemorySecureStorage());
  await storage.setConnection({
    version: 2,
    apiKey: KEY,
    className: "Saved",
    mode: "classroom",
  });
  const { app } = harness(undefined, { storage });

  await app.start();

  assert.equal(app.view().mode, "classroom");
  assert.deepEqual(Object.fromEntries(
    Object.entries(app.view().clientRoutes ?? {}).map(([id, route]) => [id, route.mode]),
  ), { codex: "native", claudeCode: "native", vsCodeChat: "native" });
});

it("publishes persisted separated Client Route state without changing legacy routing", async () => {
  const clientRouteSettings: ClientRouteSettingsStorage = {
    async load() {
      return {
        codex: { mode: "classroom", adapter: "chat" },
        claudeCode: { mode: "native", adapter: "messages" },
        vsCodeChat: { mode: "classroom", adapter: "chat" },
      };
    },
    async save() {},
  };
  const { app } = harness(undefined, { clientRouteSettings });

  await app.start();

  assert.deepEqual(app.view().clientRoutes, {
    codex: { id: "codex", mode: "classroom", adapter: "chat", health: "gray", restart: "ready" },
    claudeCode: { id: "claudeCode", mode: "native", adapter: "messages", health: "gray", restart: "ready" },
    vsCodeChat: { id: "vsCodeChat", mode: "classroom", adapter: "chat", health: "gray", restart: "ready" },
  });
  assert.deepEqual(app.view().clientModes, { codex: "native", claude: "native" });
});

it("refuses client classroom switches without models and resets both after allowlist removal", async () => {
  let models = ["one", "two"];
  const h = harness(undefined, { sessionModels: async () => models });
  await h.app.start();
  await h.app.setSwitch("classroom", "codex");
  assert.equal(h.app.view().clientModes?.codex, "native");
  await connect(h.app, "Student");
  assert.deepEqual(h.app.view().allowedModels, models);
  await h.app.setSwitch("classroom", "codex");
  models = [];
  await h.app.reloadAllowlist();
  assert.deepEqual(h.app.view().clientModes, { codex: "native", claude: "native" });
  assert.deepEqual(h.app.view().allowedModels, []);
  assert.equal(h.modelOptions(), null);
});

it("an expired Classroom API Key on Reload tells the student to redeem a new invite code", async () => {
  let expired = false;
  const h = harness(undefined, {
    sessionModels: async () => { if (expired) throw new ClassroomKeyRejectedError("expired"); return ["lesson"]; },
    catalogFetch: async () => { if (expired) throw new ClassroomKeyRejectedError("expired"); return { course_catalog_yaml: "actions: []\nsnippets: []\n" }; },
  });
  await h.app.start();
  await connect(h.app, "Student");
  expired = true;
  await h.app.reloadCatalog();
  await h.app.reloadAllowlist();
  const page = renderPage(h.app.view());
  assert.match(page, /Classroom API Key 已過期，請按「清除連線」，再按「連線」，用老師給的新邀請碼登入。/);
  assert.doesNotMatch(page, /重新載入課堂模型失敗|遠端清單不可用|找不到 classroom-installs.yaml/);
});

it("an expired Classroom API Key seen only by the course catalog still tells the student to redeem again", async () => {
  let expired = false;
  const h = harness(undefined, {
    catalogFetch: async () => { if (expired) throw new ClassroomKeyRejectedError("expired"); return { course_catalog_yaml: "actions: []\nsnippets: []\n" }; },
  });
  await h.app.start();
  await connect(h.app, "Student");
  expired = true;
  await h.app.reloadCatalog();
  await h.app.reloadAllowlist();
  assert.match(renderPage(h.app.view()), /Classroom API Key 已過期，請按「清除連線」，再按「連線」，用老師給的新邀請碼登入。/);
});

it("an invalid or disabled Classroom API Key on Reload tells the student to redeem a new invite code", async () => {
  let refused = false;
  const h = harness(undefined, {
    sessionModels: async () => { if (refused) throw new ClassroomKeyRejectedError("invalid"); return ["lesson"]; },
    catalogFetch: async () => { if (refused) throw new ClassroomKeyRejectedError("invalid"); return { course_catalog_yaml: "actions: []\nsnippets: []\n" }; },
  });
  await h.app.start();
  await connect(h.app, "Student");
  refused = true;
  await h.app.reloadCatalog();
  await h.app.reloadAllowlist();
  const page = renderPage(h.app.view());
  assert.match(page, /Classroom API Key 已失效，請按「清除連線」，再按「連線」，用老師給的新邀請碼登入。/);
  assert.doesNotMatch(page, /重新載入課堂模型失敗|遠端清單不可用|找不到 classroom-installs.yaml/);
});

it("a Classroom API Key refused by the course catalog alone is explained right after the catalog reload", async () => {
  let refused = false;
  const h = harness(undefined, {
    catalogFetch: async () => { if (refused) throw new ClassroomKeyRejectedError("invalid"); return { course_catalog_yaml: "actions: []\nsnippets: []\n" }; },
  });
  await h.app.start();
  await connect(h.app, "Student");
  refused = true;
  await h.app.reloadCatalog();
  assert.match(renderPage(h.app.view()), /Classroom API Key 已失效，請按「清除連線」，再按「連線」，用老師給的新邀請碼登入。/);
});

it("a Classroom API Key the course catalog refuses while VansPod opens is explained right away", async () => {
  const disk = persistentStorageFake();
  await disk.setConnection({ version: 2, apiKey: KEY, displayName: "Student", className: "Demo", loginMethod: "nickname", mode: "native" });
  const h = harness(undefined, {
    storage: createPersistentConnectionStorage(disk),
    sessionModels: async () => ["lesson"],
    catalogFetch: async () => { throw new ClassroomKeyRejectedError("invalid"); },
  });
  await h.app.start();
  assert.match(renderPage(h.app.view()), /Classroom API Key 已失效，請按「清除連線」，再按「連線」，用老師給的新邀請碼登入。/);
});

it("redeeming a new invite code after the Classroom API Key expired clears the expiry message", async () => {
  let expired = false;
  const h = harness(undefined, {
    sessionModels: async () => { if (expired) throw new ClassroomKeyRejectedError("expired"); return ["lesson"]; },
  });
  await h.app.start();
  await connect(h.app, "Student");
  expired = true;
  await h.app.reloadAllowlist();
  expired = false;
  await connect(h.app, "Student");
  await h.app.reloadAllowlist();
  assert.doesNotMatch(renderPage(h.app.view()), /Classroom API Key 已過期/);
});

it("a Classroom API Key that expired while VansPod was closed is explained as soon as VansPod opens", async () => {
  const disk = persistentStorageFake();
  await disk.setConnection({ version: 2, apiKey: KEY, displayName: "Student", className: "Demo", loginMethod: "nickname", mode: "native" });
  const h = harness(undefined, {
    storage: createPersistentConnectionStorage(disk),
    sessionModels: async () => { throw new ClassroomKeyRejectedError("expired"); },
    catalogFetch: async () => { throw new ClassroomKeyRejectedError("expired"); },
  });
  await h.app.start();
  assert.match(renderPage(h.app.view()), /Classroom API Key 已過期，請按「清除連線」，再按「連線」，用老師給的新邀請碼登入。/);
});

it("detects clients on startup and refresh without treating probe failure as a connection failure", async () => {
  let found = true;
  const h = harness(undefined, { async detectClient(client) {
    if (client === "claude") throw new Error("missing executable");
    return found;
  } });
  await h.app.start();
  assert.deepEqual(h.app.view().detectedClients, { codex: true, claude: false });
  found = false; await h.app.reloadAllowlist();
  assert.deepEqual(h.app.view().detectedClients, { codex: false, claude: false });
});

it("gates legacy migration with the clients detected on startup and Reload", async () => {
  let installed = { codex: false, claude: true, vsCodeChat: false };
  const migrations: Array<typeof installed> = [];
  const h = harness(undefined, {
    detectClient: async client => installed[client],
    migrateLegacyState: async (_origin, clients) => { migrations.push(structuredClone(clients!)); },
  });

  await h.app.start();
  installed = { codex: true, claude: true, vsCodeChat: true };
  await h.app.reloadAllowlist();

  assert.deepEqual(migrations, [
    { codex: false, claude: true, vsCodeChat: false },
    { codex: true, claude: true, vsCodeChat: true },
  ]);
});

it("Reload re-detects gray clients and enables every recovered route as Native", async () => {
  let installed = false;
  const starts: string[] = [];
  const runtime: ClientRouteRuntime = {
    async start(route) {
      starts.push(route);
      const port = route === "claudeCode" ? 47822 : route === "vsCodeChat" ? 47823 : 47821;
      return { route, health: "green", origin: `http://127.0.0.1:${port}` };
    },
    async stop() {},
  };
  const h = harness(undefined, {
    detectClient: async () => installed,
    clientRouteRuntime: runtime,
    vsCodeRouteSettings: {
      async initializeNative() { return { changed: false }; },
      async publish() { return { changed: false }; },
      async restore() { return { changed: false }; },
    },
  });
  await h.app.start();
  assert.deepEqual(Object.values(h.app.view().clientRoutes!).map(route => route.health), ["gray", "gray", "gray"]);
  assert.deepEqual(starts, []);
  installed = true;

  await h.app.reloadAllowlist();

  for (const route of Object.values(h.app.view().clientRoutes!)) {
    assert.equal(route.mode, "native");
    assert.equal(route.health, "green");
    assert.equal(route.restart, "ready");
  }
  assert.deepEqual(starts, ["codex", "claudeCode", "vsCodeChat"]);
});

it("keeps a failed Codex listener red and Native without writing Classroom settings", async () => {
  let saved = {
    codex: { mode: "classroom" as const, adapter: "chat" as const },
    claudeCode: { mode: "native" as const, adapter: "responses" as const },
    vsCodeChat: { mode: "native" as const, adapter: "responses" as const },
  };
  const starts: string[] = [];
  const runtime: ClientRouteRuntime = {
    async start(route): Promise<ClientRouteStart> {
      starts.push(route);
      return { route, health: "red", origin: "http://127.0.0.1:54321" };
    },
    async stop() {},
  };
  const h = harness(undefined, {
    detectClient: async client => client === "codex",
    clientRouteRuntime: runtime,
    clientRouteSettings: {
      async load() { return structuredClone(saved); },
      async save(next) { saved = structuredClone(next) as typeof saved; },
    },
  });

  await h.app.start();

  assert.deepEqual(starts, ["codex"]);
  assert.equal(h.app.view().clientRoutes?.codex.health, "red");
  assert.equal(h.app.view().clientRoutes?.codex.mode, "native");
  assert.equal(saved.codex.mode, "native");
  assert.equal(h.docs.codex.openai_base_url, undefined);
});

it("a recovered Codex listener stays Native and allows adapter preparation", async () => {
  let healthy = false;
  let saved = {
    codex: { mode: "classroom" as "native" | "classroom", adapter: "responses" as "responses" | "chat" },
    claudeCode: { mode: "native" as const, adapter: "responses" as const },
    vsCodeChat: { mode: "native" as const, adapter: "responses" as const },
  };
  const runtime: ClientRouteRuntime = {
    async start(route) { return { route, health: healthy ? "green" : "red", origin: "http://127.0.0.1:47821" }; },
    async stop() {},
  };
  const h = harness(undefined, {
    detectClient: async client => client === "codex",
    clientRouteRuntime: runtime,
    clientRouteSettings: {
      async load() { return structuredClone(saved); },
      async save(next) { saved = structuredClone(next) as typeof saved; },
    },
  });
  await h.app.start();
  healthy = true;

  await h.app.reloadAllowlist();
  await h.app.setAdapter("codex", "chat");

  assert.equal(h.app.view().clientRoutes?.codex.health, "green");
  assert.equal(h.app.view().clientRoutes?.codex.mode, "native");
  assert.equal(h.app.view().clientRoutes?.codex.adapter, "chat");
  assert.equal(saved.codex.adapter, "chat");
});

it("switches healthy Codex through its independent route state and rejects stale Native requests", async () => {
  let saved = {
    codex: { mode: "native" as "native" | "classroom", adapter: "responses" as "responses" | "chat" },
    claudeCode: { mode: "native" as const, adapter: "responses" as const },
    vsCodeChat: { mode: "native" as const, adapter: "responses" as const },
  };
  const runtime: ClientRouteRuntime = {
    async start(route) { return { route, health: "green", origin: "http://127.0.0.1:47821" }; },
    async stop() {},
  };
  const h = harness(undefined, {
    detectClient: async client => client === "codex",
    clientRouteRuntime: runtime,
    clientRouteSettings: {
      async load() { return structuredClone(saved); },
      async save(next) { saved = structuredClone(next) as typeof saved; },
    },
  });
  await h.app.start();
  await assert.rejects(h.app.forward({ client: "codex", model: "personal" }), /重開 Codex/);
  await connect(h.app, "Student");

  await h.app.setSwitch("classroom", "codex");

  assert.equal(saved.codex.mode, "classroom");
  assert.equal(h.app.view().clientRoutes?.codex.mode, "classroom");
  assert.equal(h.app.view().clientRoutes?.codex.health, "yellow");
  assert.equal(h.docs.codex.openai_base_url, `${PROXY}/v1`);
  await h.app.forward({ client: "codex", model: "later" });
  assert.equal(h.app.view().clientRoutes?.codex.health, "green");

  await h.app.setSwitch("native", "codex");
  assert.equal(saved.codex.mode, "native");
  assert.equal(h.app.view().clientRoutes?.codex.health, "green");
  await assert.rejects(h.app.forward({ client: "codex", model: "later" }), /重開 Codex/);

  await h.app.setSwitch("classroom", "codex");
  await h.app.clearConnection();
  assert.equal(saved.codex.mode, "native");
  assert.equal(h.app.view().clientRoutes?.codex.mode, "native");
});

it("switches VS Code independently, publishes its complete catalog, and becomes green after its first routed request", async () => {
  let saved = {
    codex: { mode: "native" as const, adapter: "responses" as const },
    claudeCode: { mode: "native" as const, adapter: "responses" as const },
    vsCodeChat: { mode: "native" as "native" | "classroom", adapter: "responses" as "responses" | "chat" },
  };
  const starts: string[] = [];
  const published: unknown[] = [];
  let restored = 0;
  const runtime: ClientRouteRuntime = {
    async start(route) {
      starts.push(route);
      const port = route === "vsCodeChat" ? 47823 : 47821;
      return { route, health: "green", origin: `http://127.0.0.1:${port}` };
    },
    async stop() {},
  };
  const h = harness(undefined, {
    detectClient: async client => client === "codex" || client === "vsCodeChat",
    clientRouteRuntime: runtime,
    clientRouteSettings: {
      async load() { return structuredClone(saved); },
      async save(next) { saved = structuredClone(next) as typeof saved; },
    },
    sessionModels: async () => [{
      name: "VCRouter", vendor: "customendpoint", models: [{ id: "lesson", name: "Lesson", toolCalling: true, vision: true }],
    }],
    vsCodeRouteSettings: {
      async initializeNative() { return { changed: false }; },
      async publish(value) { published.push(structuredClone(value)); return { changed: true }; },
      async restore() { restored += 1; return { changed: true }; },
    },
  });
  await h.app.start();
  await connect(h.app, "Student");

  await h.app.setSwitch("classroom", "vscode");

  assert.deepEqual(starts, ["codex", "vsCodeChat"]);
  assert.equal(saved.vsCodeChat.mode, "classroom");
  assert.equal(h.app.view().clientRoutes?.vsCodeChat.health, "yellow");
  assert.deepEqual(published[0], {
    providers: [{ name: "VCRouter", vendor: "customendpoint", models: [{ id: "lesson", name: "Lesson", toolCalling: true, vision: true }] }],
    adapter: "responses",
    origin: "http://127.0.0.1:47823",
  });
  await h.app.forward({ client: "copilot", model: "lesson" });
  assert.equal(h.app.view().clientRoutes?.vsCodeChat.health, "green");
  await h.app.setAdapter("vscode", "chat");
  assert.equal(saved.vsCodeChat.adapter, "chat");
  assert.equal(h.app.view().clientRoutes?.vsCodeChat.health, "yellow");
  await h.app.setSwitch("native", "vscode");
  assert.equal(restored, 1);
  assert.equal(h.app.view().clientRoutes?.vsCodeChat.health, "green");
  await assert.rejects(h.app.forward({ client: "copilot", model: "lesson" }), /重開 VS Code/);
});

it("returns VS Code to Native and says so when it leaves a VCRouter that no longer points at VansPod", async () => {
  let saved = {
    codex: { mode: "native" as const, adapter: "responses" as const },
    claudeCode: { mode: "native" as const, adapter: "responses" as const },
    vsCodeChat: { mode: "native" as "native" | "classroom", adapter: "responses" as "responses" | "chat" },
  };
  const h = harness(undefined, {
    detectClient: async client => client === "vsCodeChat",
    clientRouteRuntime: {
      async start(route) { return { route, health: "green", origin: "http://127.0.0.1:47823" }; },
      async stop() {},
    },
    clientRouteSettings: {
      async load() { return structuredClone(saved); },
      async save(next) { saved = structuredClone(next) as typeof saved; },
    },
    sessionModels: async () => [{ name: "VCRouter", vendor: "customendpoint", models: [{ id: "lesson" }] }],
    vsCodeRouteSettings: {
      async initializeNative() { return { changed: false }; },
      async publish() { return { changed: false }; },
      async restore() { return { changed: false, kept: true }; },
    },
  });
  await h.app.start();
  await connect(h.app, "Student");
  await h.app.setSwitch("classroom", "vscode");

  await h.app.setSwitch("native", "vscode");

  assert.equal(saved.vsCodeChat.mode, "native");
  assert.equal(h.app.view().clientRoutes?.vsCodeChat.health, "green");
  assert.match(h.app.view().notice ?? "", /VCRouter 已被修改.*沒有移除/);
});

it("marks only VS Code red when its listener collides", async () => {
  const runtime: ClientRouteRuntime = {
    async start(route) {
      if (route === "vsCodeChat") throw Object.assign(new Error("occupied"), { code: "EADDRINUSE" });
      return { route, health: "green", origin: "http://127.0.0.1:47821" };
    },
    async stop() {},
  };
  const h = harness(undefined, {
    detectClient: async client => client === "codex" || client === "vsCodeChat",
    clientRouteRuntime: runtime,
    vsCodeRouteSettings: {
      async initializeNative() { return { changed: false }; },
      async publish() { return { changed: false }; },
      async restore() { return { changed: false }; },
    },
  });

  await h.app.start();

  assert.equal(h.app.view().clientRoutes?.codex.health, "green");
  assert.equal(h.app.view().clientRoutes?.vsCodeChat.health, "red");
  assert.equal(h.app.view().clientRoutes?.claudeCode.health, "gray");
});

it("a failed VS Code listener restores its owned provider before persisting Native", async () => {
  const events: string[] = [];
  let saved = {
    codex: { mode: "native" as const, adapter: "responses" as const },
    claudeCode: { mode: "native" as const, adapter: "responses" as const },
    vsCodeChat: { mode: "classroom" as "native" | "classroom", adapter: "responses" as const },
  };
  const runtime: ClientRouteRuntime = {
    async start(route) { return { route, health: route === "vsCodeChat" ? "red" : "green", origin: "http://127.0.0.1:47823" }; },
    async stop() {},
  };
  const h = harness(undefined, {
    detectClient: async client => client === "vsCodeChat",
    clientRouteRuntime: runtime,
    clientRouteSettings: {
      async load() { return structuredClone(saved); },
      async save(next) { events.push(`save:${next.vsCodeChat.mode}`); saved = structuredClone(next) as typeof saved; },
    },
    vsCodeRouteSettings: {
      async initializeNative() { return { changed: false }; },
      async publish() { return { changed: false }; },
      async restore() { events.push("restore:vscode"); return { changed: true }; },
    },
  });

  await h.app.start();

  assert.deepEqual(events.slice(0, 2), ["restore:vscode", "save:native"]);
  assert.equal(h.app.view().clientRoutes?.vsCodeChat.health, "red");
});

it("Reload recovers a freed VS Code listener as Native and green", async () => {
  let available = false;
  const runtime: ClientRouteRuntime = {
    async start(route) {
      return { route, health: route === "vsCodeChat" && !available ? "red" : "green", origin: "http://127.0.0.1:47823" };
    },
    async stop() {},
  };
  const h = harness(undefined, {
    detectClient: async client => client === "vsCodeChat",
    clientRouteRuntime: runtime,
    vsCodeRouteSettings: {
      async initializeNative() { return { changed: false }; },
      async publish() { return { changed: false }; },
      async restore() { return { changed: false }; },
    },
  });
  await h.app.start();
  assert.equal(h.app.view().clientRoutes?.vsCodeChat.health, "red");
  available = true;

  await h.app.reloadAllowlist();

  assert.equal(h.app.view().clientRoutes?.vsCodeChat.mode, "native");
  assert.equal(h.app.view().clientRoutes?.vsCodeChat.health, "green");
  assert.equal(h.app.view().clientRoutes?.vsCodeChat.restart, "ready");
});

it("Stop restores the journal-owned VS Code provider before closing its listener", async () => {
  const events: string[] = [];
  const runtime: ClientRouteRuntime = {
    async start(route) {
      return { route, health: "green", origin: route === "vsCodeChat" ? "http://127.0.0.1:47823" : "http://127.0.0.1:47821" };
    },
    async stop(route) { events.push(`stop:${route}`); },
  };
  const h = harness(undefined, {
    detectClient: async client => client === "vsCodeChat",
    clientRouteRuntime: runtime,
    sessionModels: async () => [{ name: "VCRouter", vendor: "customendpoint", models: [{ id: "lesson" }] }],
    vsCodeRouteSettings: {
      async initializeNative() { return { changed: false }; },
      async publish() { events.push("publish:vscode"); return { changed: true }; },
      async restore() { events.push("restore:vscode"); return { changed: true }; },
    },
  });
  await h.app.start();
  await connect(h.app, "Student");
  await h.app.setSwitch("classroom", "vscode");
  events.length = 0;

  await h.app.stop();

  assert.deepEqual(events.filter(event => event.toLowerCase().includes("vscode")), ["restore:vscode", "stop:vsCodeChat"]);
});

it("Clear removes the journal-owned VS Code provider and returns the route to healthy Native", async () => {
  let restored = 0;
  const runtime: ClientRouteRuntime = {
    async start(route) { return { route, health: "green", origin: route === "vsCodeChat" ? "http://127.0.0.1:47823" : "http://127.0.0.1:47821" }; },
    async stop() {},
  };
  const h = harness(undefined, {
    detectClient: async client => client === "vsCodeChat",
    clientRouteRuntime: runtime,
    sessionModels: async () => [{ name: "VCRouter", vendor: "customendpoint", models: [{ id: "lesson" }] }],
    vsCodeRouteSettings: {
      async initializeNative() { return { changed: false }; },
      async publish() { return { changed: true }; },
      async restore() { restored += 1; return { changed: true }; },
    },
  });
  await h.app.start();
  await connect(h.app, "Student");
  await h.app.setSwitch("classroom", "vscode");

  await h.app.clearConnection();

  assert.equal(restored, 1);
  assert.equal(h.app.view().clientRoutes?.vsCodeChat.mode, "native");
  assert.equal(h.app.view().clientRoutes?.vsCodeChat.health, "green");
  assert.equal(h.app.view().clientRoutes?.vsCodeChat.restart, "ready");
});

it("keeps VS Code yellow while it still owes a restart after an unchanged republish", async () => {
  const publishes = [true, false];
  const runtime: ClientRouteRuntime = {
    async start(route) { return { route, health: "green", origin: route === "vsCodeChat" ? "http://127.0.0.1:47823" : "http://127.0.0.1:47821" }; },
    async stop() {},
  };
  const h = harness(undefined, {
    detectClient: async client => client === "vsCodeChat",
    clientRouteRuntime: runtime,
    sessionModels: async () => [{ name: "VCRouter", vendor: "customendpoint", models: [{ id: "lesson" }] }],
    vsCodeRouteSettings: {
      async initializeNative() { return { changed: false }; },
      async publish() { return { changed: publishes.shift() ?? false }; },
      async restore() { return { changed: false }; },
    },
  });
  await h.app.start();
  await connect(h.app, "Student");
  await h.app.setSwitch("classroom", "vscode");
  assert.equal(h.app.view().clientRoutes?.vsCodeChat.health, "yellow");

  await connect(h.app, "Student");

  assert.deepEqual(h.app.view().modelRestart, ["vscode"]);
  assert.equal(h.app.view().clientRoutes?.vsCodeChat.mode, "classroom");
  assert.equal(h.app.view().clientRoutes?.vsCodeChat.health, "yellow");
  assert.equal(h.app.view().clientRoutes?.vsCodeChat.restart, "restart-required");
});

it("publishes the first allowlist model to Claude Code on switch and again when Reload changes it", async () => {
  const running = new Set<string>();
  const origin = (route: string) => `http://127.0.0.1:${route === "claudeCode" ? 47822 : 47821}`;
  const runtime: ClientRouteRuntime = {
    async start(route) {
      running.add(route);
      return { route, health: "green", origin: origin(route) };
    },
    current(route) {
      return running.has(route) ? { route, health: "green", origin: origin(route) } : undefined;
    },
    async stop(route) { if (route) running.delete(route); },
  };
  let models = ["vcr-auto", "later"];
  const published: Array<string | undefined> = [];
  const h = harness(undefined, {
    detectClient: async () => true,
    clientRouteRuntime: runtime,
    sessionModels: async () => models,
    async setClaudeCodeRoute(classroom, _proxyBaseUrl, model) { if (classroom) published.push(model); },
  });
  await h.app.start();
  await connect(h.app, "Student");
  await h.app.setSwitch("classroom", "claude");
  assert.deepEqual(published, ["vcr-auto"]);

  await h.app.reloadAllowlist();
  assert.deepEqual(published, ["vcr-auto"]);

  models = ["later", "vcr-auto"];
  await h.app.reloadAllowlist();
  assert.deepEqual(published, ["vcr-auto", "later"]);
});

it("Clear commits credential revocation before independent route recovery and Reload retries every failed journal", async () => {
  const storage = createConnectionStorage(createMemorySecureStorage());
  const running = new Set<string>();
  const restoreAttempts = { codex: 0, claudeCode: 0, vsCodeChat: 0 };
  let failRecovery = false;
  const assertRevoked = async () => {
    assert.equal((await storage.getConnection())?.apiKey, undefined);
  };
  const runtime: ClientRouteRuntime = {
    async start(route) {
      running.add(route);
      const port = route === "codex" ? 47821 : route === "claudeCode" ? 47822 : 47823;
      return { route, health: "green", origin: `http://127.0.0.1:${port}` };
    },
    current(route) {
      if (!running.has(route)) return undefined;
      const port = route === "codex" ? 47821 : route === "claudeCode" ? 47822 : 47823;
      return { route, health: "green", origin: `http://127.0.0.1:${port}` };
    },
    async stop(route) { if (route) running.delete(route); },
  };
  const h = harness(undefined, {
    storage,
    detectClient: async () => true,
    clientRouteRuntime: runtime,
    async setModelOptions(value) {
      if (value !== null) return;
      restoreAttempts.codex += 1;
      await assertRevoked();
      if (failRecovery) throw new Error(`Codex restore denied ${KEY}`);
    },
    async setClaudeCodeRoute(classroom) {
      if (classroom) return;
      restoreAttempts.claudeCode += 1;
      await assertRevoked();
      if (failRecovery) throw new Error(`Claude restore denied ${KEY}`);
    },
    vsCodeRouteSettings: {
      async initializeNative() { return { changed: false }; },
      async publish() { return { changed: true }; },
      async restore() {
        restoreAttempts.vsCodeChat += 1;
        await assertRevoked();
        if (failRecovery) throw new Error(`VS Code restore denied ${KEY}`);
        return { changed: true };
      },
    },
  });
  await h.app.start();
  await connect(h.app, "Student");
  await h.app.setSwitch("classroom", "codex");
  await h.app.setSwitch("classroom", "claude");
  await h.app.setSwitch("classroom", "vscode");
  failRecovery = true;

  await h.app.clearConnection();

  assert.equal(await storage.getConnection(), undefined);
  const failedRoutes = h.app.view().clientRoutes!;
  assert.deepEqual({
    codex: failedRoutes.codex.health,
    claudeCode: failedRoutes.claudeCode.health,
    vsCodeChat: failedRoutes.vsCodeChat.health,
  }, { codex: "red", claudeCode: "red", vsCodeChat: "red" });
  assert.deepEqual([...running].sort(), ["claudeCode", "codex", "vsCodeChat"]);
  await assert.rejects(h.app.forward({ client: "codex", model: "later" }), /重開 Codex/);
  await assert.rejects(h.app.forward({ client: "claude", model: "later" }), /重開 Claude Code/);
  await assert.rejects(h.app.forward({ client: "copilot", model: "later" }), /重開 VS Code/);
  assert.deepEqual(h.sent(), []);
  assert.equal(JSON.stringify(h.app.view()).includes(KEY), false);

  failRecovery = false;
  const attemptsAfterClear = { ...restoreAttempts };
  await h.app.reloadAllowlist();

  assert.equal(restoreAttempts.codex, attemptsAfterClear.codex + 1);
  assert.equal(restoreAttempts.claudeCode, attemptsAfterClear.claudeCode + 1);
  assert.equal(restoreAttempts.vsCodeChat, attemptsAfterClear.vsCodeChat + 1);
  const recoveredRoutes = h.app.view().clientRoutes!;
  assert.deepEqual({
    codex: recoveredRoutes.codex.health,
    claudeCode: recoveredRoutes.claudeCode.health,
    vsCodeChat: recoveredRoutes.vsCodeChat.health,
  }, { codex: "green", claudeCode: "green", vsCodeChat: "green" });
});

it("a failed Codex request leaves the waiting route yellow until a request succeeds", async () => {
  const runtime: ClientRouteRuntime = {
    async start(route) { return { route, health: "green", origin: "http://127.0.0.1:47821" }; },
    async stop() {},
  };
  let upstreamOk = false;
  const h = harness(undefined, {
    detectClient: async client => client === "codex",
    clientRouteRuntime: runtime,
    send: async () => ({ ok: upstreamOk }),
  });
  await h.app.start();
  await connect(h.app, "Student");
  await h.app.setSwitch("classroom", "codex");
  assert.equal(h.app.view().clientRoutes?.codex.health, "yellow");

  await h.app.forward({ client: "codex", model: h.app.view().allowedModels![0] });
  assert.equal(h.app.view().clientRoutes?.codex.health, "yellow");

  upstreamOk = true;
  await h.app.forward({ client: "codex", model: h.app.view().allowedModels![0] });
  assert.equal(h.app.view().clientRoutes?.codex.health, "green");
});

it("a successful VS Code request turns the waiting route green and drops its restart reminder, a failed one does not", async () => {
  const runtime: ClientRouteRuntime = {
    async start(route) { return { route, health: "green", origin: route === "vsCodeChat" ? "http://127.0.0.1:47823" : "http://127.0.0.1:47821" }; },
    async stop() {},
  };
  let upstreamOk = false;
  const h = harness(undefined, {
    detectClient: async client => client === "vsCodeChat",
    clientRouteRuntime: runtime,
    send: async () => ({ ok: upstreamOk }),
    sessionModels: async () => [{ name: "VCRouter", vendor: "customendpoint", models: [{ id: "lesson" }] }],
    vsCodeRouteSettings: {
      async initializeNative() { return { changed: false }; },
      async publish() { return { changed: true }; },
      async restore() { return { changed: true }; },
    },
  });
  await h.app.start();
  await connect(h.app, "Student");
  await h.app.setSwitch("classroom", "vscode");
  assert.equal(h.app.view().clientRoutes?.vsCodeChat.health, "yellow");
  assert.deepEqual(h.app.view().modelRestart, ["vscode"]);

  await h.app.forward({ client: "copilot", model: "lesson" });
  assert.equal(h.app.view().clientRoutes?.vsCodeChat.health, "yellow");
  assert.deepEqual(h.app.view().modelRestart, ["vscode"]);

  upstreamOk = true;
  await h.app.forward({ client: "copilot", model: "lesson" });

  assert.equal(h.app.view().clientRoutes?.vsCodeChat.health, "green");
  assert.equal(h.app.view().modelRestart, undefined);
});

it("an authoritative empty allowlist restores VS Code to Native", async () => {
  let providers: Array<Record<string, unknown>> = [{ name: "VCRouter", vendor: "customendpoint", models: [{ id: "lesson" }] }];
  let restored = 0;
  const runtime: ClientRouteRuntime = {
    async start(route) { return { route, health: "green", origin: route === "vsCodeChat" ? "http://127.0.0.1:47823" : "http://127.0.0.1:47821" }; },
    async stop() {},
  };
  const h = harness(undefined, {
    detectClient: async client => client === "vsCodeChat",
    clientRouteRuntime: runtime,
    sessionModels: async () => providers,
    vsCodeRouteSettings: {
      async initializeNative() { return { changed: false }; },
      async publish() { return { changed: true }; },
      async restore() { restored += 1; return { changed: true }; },
    },
  });
  await h.app.start();
  await connect(h.app, "Student");
  await h.app.setSwitch("classroom", "vscode");
  providers = [];

  await h.app.reloadAllowlist();

  assert.equal(restored, 1);
  assert.equal(h.app.view().clientRoutes?.vsCodeChat.mode, "native");
  assert.equal(h.app.view().clientRoutes?.vsCodeChat.health, "green");
});

it("an authoritative empty allowlist independently restores every Classroom route to healthy Native", async () => {
  let ids = ["lesson"];
  const restored: string[] = [];
  const runtime: ClientRouteRuntime = {
    async start(route) {
      const port = route === "claudeCode" ? 47822 : route === "vsCodeChat" ? 47823 : 47821;
      return { route, health: "green", origin: `http://127.0.0.1:${port}` };
    },
    current(route) {
      const port = route === "claudeCode" ? 47822 : route === "vsCodeChat" ? 47823 : 47821;
      return { route, health: "green", origin: `http://127.0.0.1:${port}` };
    },
    async stop() {},
  };
  const h = harness(undefined, {
    detectClient: async () => true,
    clientRouteRuntime: runtime,
    sessionModels: async () => [{ name: "VCRouter", models: ids.map(id => ({ id })) }],
    setModelOptions: async value => { if (value === null) restored.push("codex"); },
    setClaudeCodeRoute: async classroom => { if (!classroom) restored.push("claudeCode"); },
    vsCodeRouteSettings: {
      async initializeNative() { return { changed: false }; },
      async publish() { return { changed: true }; },
      async restore() { restored.push("vsCodeChat"); return { changed: true }; },
    },
  });
  await h.app.start();
  await connect(h.app, "Student");
  await h.app.setSwitch("classroom", "codex");
  await h.app.setSwitch("classroom", "claude");
  await h.app.setSwitch("classroom", "vscode");
  restored.length = 0;
  ids = [];

  await h.app.reloadAllowlist();

  assert.deepEqual(h.app.view().allowedModels, []);
  for (const route of Object.values(h.app.view().clientRoutes!)) {
    assert.equal(route.mode, "native");
    assert.equal(route.health, "green");
    assert.equal(route.restart, "ready");
  }
  assert.equal(restored.includes("codex"), true);
  assert.equal(restored.includes("claudeCode"), true);
  assert.equal(restored.includes("vsCodeChat"), true);
});

it("an empty allowlist keeps a failed Codex restoration red and retryable without blocking other routes", async () => {
  let ids = ["lesson"];
  let failCodexRestore = true;
  const restored: string[] = [];
  const runtime: ClientRouteRuntime = {
    async start(route) {
      const port = route === "claudeCode" ? 47822 : route === "vsCodeChat" ? 47823 : 47821;
      return { route, health: "green", origin: `http://127.0.0.1:${port}` };
    },
    current(route) {
      const port = route === "claudeCode" ? 47822 : route === "vsCodeChat" ? 47823 : 47821;
      return { route, health: "green", origin: `http://127.0.0.1:${port}` };
    },
    async stop() {},
  };
  const h = harness(undefined, {
    detectClient: async () => true,
    clientRouteRuntime: runtime,
    sessionModels: async () => [{ name: "VCRouter", models: ids.map(id => ({ id })) }],
    setModelOptions: async value => {
      if (value === null) {
        restored.push("codex");
        if (failCodexRestore) throw new Error("synthetic Codex restore failure");
      }
    },
    setClaudeCodeRoute: async classroom => { if (!classroom) restored.push("claudeCode"); },
    vsCodeRouteSettings: {
      async initializeNative() { return { changed: false }; },
      async publish() { return { changed: true }; },
      async restore() { restored.push("vsCodeChat"); return { changed: true }; },
    },
  });
  await h.app.start();
  await connect(h.app, "Student");
  await h.app.setSwitch("classroom", "codex");
  await h.app.setSwitch("classroom", "claude");
  await h.app.setSwitch("classroom", "vscode");
  restored.length = 0;
  ids = [];

  await assert.doesNotReject(h.app.reloadAllowlist());

  assert.equal(h.app.view().clientRoutes?.codex.mode, "native");
  assert.equal(h.app.view().clientRoutes?.codex.health, "red");
  assert.equal(h.app.view().clientRoutes?.claudeCode.health, "green");
  assert.equal(h.app.view().clientRoutes?.vsCodeChat.health, "green");
  assert.equal(restored.includes("claudeCode"), true);
  assert.equal(restored.includes("vsCodeChat"), true);

  failCodexRestore = false;
  await h.app.reloadAllowlist();

  assert.equal(h.app.view().clientRoutes?.codex.mode, "native");
  assert.equal(h.app.view().clientRoutes?.codex.health, "green");
  assert.equal(restored.filter(route => route === "codex").length >= 2, true);
});

it("Reload republishes same-ID VS Code capability changes and leaves identical content green", async () => {
  let vision = false;
  let intended = "";
  const writes: string[] = [];
  const runtime: ClientRouteRuntime = {
    async start(route) { return { route, health: "green", origin: route === "vsCodeChat" ? "http://127.0.0.1:47823" : "http://127.0.0.1:47821" }; },
    async stop() {},
  };
  const h = harness(undefined, {
    detectClient: async client => client === "vsCodeChat",
    clientRouteRuntime: runtime,
    sessionModels: async () => [{ name: "VCRouter", vendor: "customendpoint", models: [{ id: "lesson", vision }] }],
    vsCodeRouteSettings: {
      async initializeNative() { return { changed: false }; },
      async publish(value) {
        const next = JSON.stringify(value);
        const changed = next !== intended;
        intended = next;
        writes.push(next);
        return { changed };
      },
      async restore() { return { changed: true }; },
    },
  });
  await h.app.start();
  await connect(h.app, "Student");
  await h.app.setSwitch("classroom", "vscode");
  await h.app.forward({ client: "copilot", model: "lesson" });
  assert.equal(h.app.view().clientRoutes?.vsCodeChat.health, "green");
  vision = true;

  await h.app.reloadAllowlist();

  assert.equal(writes.length, 2);
  assert.match(writes[1]!, /"vision":true/);
  assert.equal(h.app.view().clientRoutes?.vsCodeChat.health, "yellow");
  await h.app.forward({ client: "copilot", model: "lesson" });
  await h.app.reloadAllowlist();
  assert.equal(writes.length, 2);
  assert.equal(h.app.view().clientRoutes?.vsCodeChat.health, "green");
});

it("Reload marks only Classroom routes with changed native catalogs yellow", async () => {
  let ids = ["lesson"];
  const runtime: ClientRouteRuntime = {
    async start(route) {
      const port = route === "claudeCode" ? 47822 : route === "vsCodeChat" ? 47823 : 47821;
      return { route, health: "green", origin: `http://127.0.0.1:${port}` };
    },
    current(route) {
      const port = route === "claudeCode" ? 47822 : route === "vsCodeChat" ? 47823 : 47821;
      return { route, health: "green", origin: `http://127.0.0.1:${port}` };
    },
    async stop() {},
  };
  const h = harness(undefined, {
    detectClient: async client => client !== "vsCodeChat",
    clientRouteRuntime: runtime,
    sessionModels: async () => ids,
  });
  await h.app.start();
  await connect(h.app, "Student");
  await h.app.setSwitch("classroom", "codex");
  await h.app.setSwitch("classroom", "claude");
  await h.app.forward({ client: "codex", model: "lesson" });
  await h.app.forward({ client: "claude", model: "lesson" });

  await h.app.reloadAllowlist();
  assert.equal(h.app.view().clientRoutes?.codex.health, "green");
  assert.equal(h.app.view().clientRoutes?.claudeCode.health, "green");

  ids = ["lesson", "new-model"];
  await h.app.reloadAllowlist();

  assert.equal(h.app.view().clientRoutes?.codex.health, "yellow");
  assert.equal(h.app.view().clientRoutes?.codex.restart, "restart-required");
  assert.equal(h.app.view().clientRoutes?.claudeCode.health, "yellow");
  assert.equal(h.app.view().clientRoutes?.claudeCode.restart, "restart-required");
  assert.equal(h.app.view().clientRoutes?.vsCodeChat.health, "gray");

  await h.app.reloadAllowlist();
  assert.equal(h.app.view().clientRoutes?.codex.health, "yellow");
  assert.equal(h.app.view().clientRoutes?.claudeCode.health, "yellow");

  await h.app.forward({ client: "codex", model: "new-model" });
  await h.app.forward({ client: "claude", model: "new-model" });
  await h.app.reloadAllowlist();
  assert.equal(h.app.view().clientRoutes?.codex.health, "green");
  assert.equal(h.app.view().clientRoutes?.claudeCode.health, "green");
});

it("session replacement restores the old VS provider and publishes the new classroom catalog", async () => {
  let id = "old-model";
  const events: string[] = [];
  const runtime: ClientRouteRuntime = {
    async start(route) { return { route, health: "green", origin: route === "vsCodeChat" ? "http://127.0.0.1:47823" : "http://127.0.0.1:47821" }; },
    async stop() {},
  };
  const h = harness(undefined, {
    detectClient: async client => client === "vsCodeChat",
    clientRouteRuntime: runtime,
    sessionModels: async () => [{ name: "VCRouter", vendor: "customendpoint", models: [{ id }] }],
    vsCodeRouteSettings: {
      async initializeNative() { return { changed: false }; },
      async publish(value) { events.push(`publish:${((value.providers[0]!.models as Array<Record<string, unknown>>)[0]!.id)}`); return { changed: true }; },
      async restore() { events.push("restore:vscode"); return { changed: true }; },
    },
  });
  await h.app.start();
  await connect(h.app, "Student");
  await h.app.setSwitch("classroom", "vscode");
  events.length = 0;
  id = "new-model";

  await connect(h.app, "Student");

  assert.deepEqual(events, ["restore:vscode", "publish:new-model"]);
  assert.equal(h.app.view().clientRoutes?.vsCodeChat.mode, "classroom");
  assert.equal(h.app.view().clientRoutes?.vsCodeChat.health, "yellow");
});

it("a committed session replacement persists VS Native and red when provider restoration fails", async () => {
  let failRestore = false;
  let saved = {
    codex: { mode: "native" as const, adapter: "responses" as const },
    claudeCode: { mode: "native" as const, adapter: "responses" as const },
    vsCodeChat: { mode: "native" as "native" | "classroom", adapter: "responses" as const },
  };
  const runtime: ClientRouteRuntime = {
    async start(route) { return { route, health: "green", origin: route === "vsCodeChat" ? "http://127.0.0.1:47823" : "http://127.0.0.1:47821" }; },
    async stop() {},
  };
  const h = harness(undefined, {
    detectClient: async client => client === "vsCodeChat",
    clientRouteRuntime: runtime,
    clientRouteSettings: {
      async load() { return structuredClone(saved); },
      async save(next) { saved = structuredClone(next) as typeof saved; },
    },
    sessionModels: async () => [{ name: "VCRouter", vendor: "customendpoint", models: [{ id: "lesson" }] }],
    vsCodeRouteSettings: {
      async initializeNative() { return { changed: false }; },
      async publish() { return { changed: true }; },
      async restore() { if (failRestore) throw new Error("provider restore denied"); return { changed: true }; },
    },
  });
  await h.app.start();
  await connect(h.app, "Student");
  await h.app.setSwitch("classroom", "vscode");
  failRestore = true;

  await connect(h.app, "Student");

  assert.equal(h.app.view().connected, true);
  assert.equal(saved.vsCodeChat.mode, "native");
  assert.equal(h.app.view().clientRoutes?.vsCodeChat.mode, "native");
  assert.equal(h.app.view().clientRoutes?.vsCodeChat.health, "red");
});

it("stops the Codex listener only after restoring its Native settings", async () => {
  const events: string[] = [];
  const runtime: ClientRouteRuntime = {
    async start(route) { return { route, health: "green", origin: "http://127.0.0.1:47821" }; },
    async stop(route) { events.push(`stop:${route}`); },
  };
  const h = harness(undefined, {
    detectClient: async client => client === "codex",
    clientRouteRuntime: runtime,
    async setModelOptions(value) { if (value === null) events.push("restore"); },
  });
  await h.app.start();
  events.length = 0;

  await h.app.stop();

  assert.deepEqual(events, ["restore", "stop:codex", "stop:claudeCode", "stop:vsCodeChat"]);
});

it("republishes the saved Codex Classroom config and catalogs after orderly Stop and relaunch", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vanspod-codex-relaunch-"));
  const paths = {
    codex: path.join(root, "config.toml"),
    claude: path.join(root, "settings.json"),
    vsCode: path.join(root, "vscode.json"),
  };
  const storage = persistentStorageFake();
  let saved = {
    codex: { mode: "native" as "native" | "classroom", adapter: "responses" as const },
    claudeCode: { mode: "native" as const, adapter: "responses" as const },
    vsCodeChat: { mode: "native" as const, adapter: "responses" as const },
  };
  const clientRouteSettings: ClientRouteSettingsStorage = {
    async load() { return structuredClone(saved); },
    async save(next) { saved = structuredClone(next) as typeof saved; },
  };
  const runtime: ClientRouteRuntime = {
    async start(route) { return { route, health: "green", origin: PROXY }; },
    async stop() {},
  };
  const diskRoutes = createRouteFiles(paths);
  const routeWrite = async (value: ModelOptions | null) => diskRoutes.setCodexRoute(value ? {
    mode: "classroom",
    ids: value.ids,
    selectedModel: value.codexModel,
    proxyBaseUrl: value.proxyBaseUrl,
  } : { mode: "native", proxyBaseUrl: PROXY });
  try {
    await fs.writeFile(paths.codex, 'model = "personal"\n');
    const first = harness(undefined, { storage, clientRouteSettings, clientRouteRuntime: runtime, detectClient: async client => client === "codex", setModelOptions: routeWrite });
    await first.app.start();
    await connect(first.app, "Student");
    await first.app.setSwitch("classroom", "codex");
    assert.match(await fs.readFile(paths.codex, "utf8"), /model = "VCRouter\/second-looking-but-first"/);

    await first.app.stop();
    assert.match(await fs.readFile(paths.codex, "utf8"), /model = "personal"/);

    const restarted = harness(undefined, { storage, clientRouteSettings, clientRouteRuntime: runtime, detectClient: async client => client === "codex", setModelOptions: routeWrite });
    await restarted.app.start();

    const config = await fs.readFile(paths.codex, "utf8");
    const catalog = JSON.parse(await fs.readFile(path.join(root, "classroom-catalog.json"), "utf8"));
    const cache = JSON.parse(await fs.readFile(path.join(root, "models_cache.json"), "utf8"));
    assert.equal(restarted.app.view().clientRoutes?.codex.mode, "classroom");
    assert.match(config, /openai_base_url = "http:\/\/127\.0\.0\.1:47821\/v1"/);
    assert.match(config, /model_catalog_json/);
    assert.deepEqual(catalog.models.map((model: { slug: string }) => model.slug), ["VCRouter/second-looking-but-first", "VCRouter/later"]);
    assert.deepEqual(cache.models.map((model: { slug: string }) => model.slug), ["VCRouter/second-looking-but-first", "VCRouter/later"]);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

it("Stop restores separated routes without touching the retired combined Claude seam or adapter preferences", async () => {
  const stopped: string[] = [];
  const runtime: ClientRouteRuntime = {
    async start(route) {
      const port = route === "codex" ? 47821 : route === "claudeCode" ? 47822 : 47823;
      return { route, health: "green", origin: `http://127.0.0.1:${port}` };
    },
    async stop(route) { if (route) stopped.push(route); },
  };
  const h = harness(undefined, {
    detectClient: async () => true,
    clientRouteRuntime: runtime,
    vsCodeRouteSettings: {
      async initializeNative() { return { changed: false }; },
      async publish() { return { changed: true }; },
      async restore() { return { changed: true }; },
    },
  });
  await h.app.start();
  await h.app.setAdapter("codex", "chat");
  await h.app.setAdapter("claude", "messages");
  await h.app.setAdapter("vscode", "chat");
  await h.app.stop();

  assert.deepEqual(stopped, ["codex", "claudeCode", "vsCodeChat"]);
  assert.deepEqual({
    codex: h.app.view().clientRoutes?.codex.adapter,
    claudeCode: h.app.view().clientRoutes?.claudeCode.adapter,
    vsCodeChat: h.app.view().clientRoutes?.vsCodeChat.adapter,
  }, { codex: "chat", claudeCode: "messages", vsCodeChat: "chat" });
});

it("keeps a failed Claude Code listener red and Native without affecting Codex", async () => {
  const starts: string[] = [];
  const runtime: ClientRouteRuntime = {
    async start(route) {
      starts.push(route);
      return {
        route,
        health: route === "claudeCode" ? "red" : "green",
        origin: route === "claudeCode" ? "http://127.0.0.1:47822" : "http://127.0.0.1:47821",
      };
    },
    async stop() {},
  };
  const h = harness(undefined, {
    detectClient: async () => true,
    clientRouteRuntime: runtime,
  });

  await h.app.start();

  assert.deepEqual(starts, ["codex", "claudeCode", "vsCodeChat"]);
  assert.equal(h.app.view().clientRoutes?.codex.health, "green");
  assert.equal(h.app.view().clientRoutes?.claudeCode.health, "red");
  assert.equal(h.app.view().clientRoutes?.claudeCode.mode, "native");
  assert.equal(h.docs.claudeTerminal.ANTHROPIC_BASE_URL, undefined);
  assert.equal(h.docs.vsCode["claudeCode.environmentVariables"], undefined);
});

it("stops healthy routes while retaining a Claude listener whose Native restoration fails", async () => {
  const stopped: string[] = [];
  const runtime: ClientRouteRuntime = {
    async start(route) {
      return { route, health: "green", origin: route === "claudeCode" ? "http://127.0.0.1:47822" : "http://127.0.0.1:47821" };
    },
    async stop(route) { if (route) stopped.push(route); },
  };
  let failRestore = false;
  const h = harness(undefined, {
    detectClient: async () => true,
    clientRouteRuntime: runtime,
    async setClaudeCodeRoute(classroom) {
      if (!classroom && failRestore) throw new Error(`synthetic restore denial ${KEY}`);
    },
  });
  await h.app.start();
  await connect(h.app, "Student");
  failRestore = true;

  await assert.rejects(h.app.stop(), (error: unknown) => {
    assert.match(String(error), /synthetic restore denial/);
    assert.equal(String(error).includes(KEY), false);
    return true;
  });

  assert.deepEqual(stopped, ["codex", "vsCodeChat"]);
  assert.equal(h.app.view().clientRoutes?.claudeCode.health, "red");
  await assert.rejects(h.app.forward({ client: "claude", model: "later" }), (error: unknown) => {
    assert.match(String(error), /重開 Claude Code/);
    assert.equal(String(error).includes(KEY), false);
    return true;
  });
  assert.deepEqual(h.sent(), []);
});

it("switches Claude Code independently, supports all three adapters, and rejects stale or disallowed requests", async () => {
  let saved = {
    codex: { mode: "native" as const, adapter: "responses" as const },
    claudeCode: { mode: "native" as "native" | "classroom", adapter: "responses" as "responses" | "chat" | "messages" },
    vsCodeChat: { mode: "native" as const, adapter: "responses" as const },
  };
  const runtime: ClientRouteRuntime = {
    async start(route) {
      return { route, health: "green", origin: route === "claudeCode" ? "http://127.0.0.1:47822" : "http://127.0.0.1:47821" };
    },
    async stop() {},
  };
  const h = harness(undefined, {
    detectClient: async client => client === "claude",
    clientRouteRuntime: runtime,
    clientRouteSettings: {
      async load() { return structuredClone(saved); },
      async save(next) { saved = structuredClone(next) as typeof saved; },
    },
  });
  await h.app.start();
  await assert.rejects(h.app.forward({ client: "claude", model: "personal" }), /重開 Claude Code/);
  await connect(h.app, "Student");

  await h.app.setAdapter("claude", "messages");
  await h.app.setSwitch("classroom", "claude");

  assert.equal(saved.claudeCode.mode, "classroom");
  assert.equal(saved.claudeCode.adapter, "messages");
  assert.equal(h.app.view().clientRoutes?.claudeCode.health, "yellow");
  assert.equal(h.docs.claudeTerminal.ANTHROPIC_BASE_URL, "http://127.0.0.1:47822");
  assert.equal(h.docs.vsCode["claudeCode.environmentVariables"], undefined);
  await assert.rejects(h.app.forward({ client: "claude", model: "not-allowed" }), /不在課堂允許清單/);
  await h.app.forward({ client: "claude", model: "later" });
  assert.equal(h.sent().at(-1)?.adapter, "messages");
  assert.equal(h.app.view().clientRoutes?.claudeCode.health, "green");

  await h.app.setAdapter("claude", "chat");
  assert.equal(h.app.view().clientRoutes?.claudeCode.health, "yellow");
  await h.app.setSwitch("native", "claude");
  assert.equal(h.app.view().clientRoutes?.claudeCode.health, "green");
  assert.equal(h.docs.claudeTerminal.ANTHROPIC_BASE_URL, undefined);
  await assert.rejects(h.app.forward({ client: "claude", model: "later" }), /重開 Claude Code/);
});

it("switching adapters leaves an ongoing send unchanged and applies to the next request", async () => {
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const choices: string[] = [];
  const h = harness(undefined, { async send(upstream) { choices.push(upstream.adapter ?? "native"); if (choices.length === 1) { entered(); await gate; } } });
  await h.app.start(); await connect(h.app, "Student"); await h.app.setSwitch("classroom");
  const ongoing = h.app.forward({ client: "codex", model: "later" }); await started;
  await h.app.setAdapter("codex", "chat");
  await h.app.forward({ client: "codex", model: "later" }); release(); await ongoing;
  assert.deepEqual(choices, ["responses", "chat"]);
});

it("simultaneous route traffic keeps each route model and adapter snapshot across Reload", async () => {
  let ids = ["shared"];
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const allSending = new Promise<void>(resolve => { entered = resolve; });
  let active = 0;
  const runtime: ClientRouteRuntime = {
    async start(route) {
      const port = route === "claudeCode" ? 47822 : route === "vsCodeChat" ? 47823 : 47821;
      return { route, health: "green", origin: `http://127.0.0.1:${port}` };
    },
    current(route) {
      const port = route === "claudeCode" ? 47822 : route === "vsCodeChat" ? 47823 : 47821;
      return { route, health: "green", origin: `http://127.0.0.1:${port}` };
    },
    async stop() {},
  };
  const h = harness(undefined, {
    detectClient: async () => true,
    clientRouteRuntime: runtime,
    sessionModels: async () => [{ name: "VCRouter", models: ids.map(id => ({ id })) }],
    send: async () => { active += 1; if (active === 3) entered(); await gate; },
    vsCodeRouteSettings: {
      async initializeNative() { return { changed: false }; },
      async publish() { return { changed: true }; },
      async restore() { return { changed: true }; },
    },
  });
  await h.app.start();
  await connect(h.app, "Student");
  await h.app.setAdapter("codex", "chat");
  await h.app.setAdapter("claude", "messages");
  await h.app.setAdapter("vscode", "chat");
  await h.app.setSwitch("classroom", "codex");
  await h.app.setSwitch("classroom", "claude");
  await h.app.setSwitch("classroom", "vscode");

  const requests = [
    h.app.forward({ client: "codex", model: "shared" }),
    h.app.forward({ client: "claude", model: "shared" }),
    h.app.forward({ client: "copilot", model: "shared" }),
  ];
  await allSending;
  ids = ["next"];
  await h.app.reloadAllowlist();

  assert.deepEqual(h.sent().map(({ client, model, adapter }) => ({ client, model, adapter })), [
    { client: "codex", model: "shared", adapter: "chat" },
    { client: "claude", model: "shared", adapter: "messages" },
    { client: "copilot", model: "shared", adapter: "chat" },
  ]);
  for (const client of ["codex", "claude", "copilot"] as const) {
    await assert.rejects(h.app.forward({ client, model: "shared" }), /shared.*不在課堂允許清單/);
  }
  release();
  await Promise.all(requests);
});

it("failed adapter persistence keeps the old preference and shows a safe notice", async () => {
  const h = harness(undefined, { adapterSettings: { async load() { return { codex: "responses", claude: "responses" }; }, async save() { throw new Error(KEY); } } });
  await h.app.start(); await connect(h.app, "Student"); await h.app.setSwitch("classroom"); await h.app.setAdapter("codex", "chat");
  assert.deepEqual(h.app.view().adapters, { codex: "responses", claude: "responses" });
  assert.match(h.app.view().adapterNotice ?? "", /無法儲存/);
  assert.doesNotMatch(renderPage(h.app.view()), /vcr_sk_nick/);
});

describe("VansPod connection", () => {
  it("opens the Authorization Page with PKCE and state, then connects when the browser comes back", async () => {
    const { app, opened, tokenCalls, storedConnection } = harness();
    await app.startConnection();
    assert.equal(opened.length, 1);
    const url = new URL(opened[0]!);
    assert.equal(`${url.origin}${url.pathname}`, AUTHORIZE_URL);
    assert.equal(url.searchParams.get("response_type"), "code");
    assert.equal(url.searchParams.get("client_id"), "vanspod");
    assert.equal(url.searchParams.get("scope"), "openid classroom");
    assert.equal(url.searchParams.get("redirect_uri"), `${PROXY}/oauth/callback`);
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
    const state = url.searchParams.get("state") ?? "";
    assert.ok(state.length >= 16);
    assert.equal(app.view().connecting, true);
    assert.equal(app.view().connected, false);

    await app.finishConnection({ code: "auth-code", state });
    assert.equal(tokenCalls.length, 1);
    const call = tokenCalls[0]!;
    assert.equal(call.code, "auth-code");
    assert.equal(call.redirect_uri, `${PROXY}/oauth/callback`);
    const challenge = createHash("sha256").update(call.code_verifier).digest("base64url");
    assert.equal(url.searchParams.get("code_challenge"), challenge);

    const view = app.view();
    assert.equal(view.connected, true);
    assert.equal(view.connecting, undefined);
    assert.equal(view.courseTitle, "Demo");
    assert.equal(view.sessionTitle, "Week 1");
    assert.equal(view.classLabel, "Demo · Week 1");
    assert.equal(view.displayName, "Ada");
    assert.equal(JSON.stringify(view).includes(KEY), false);
    assert.deepEqual(await storedConnection(), {
      version: 2, apiKey: KEY, displayName: "Ada", className: "Demo", sessionName: "Week 1",
      classSessionId: 99, loginMethod: "nickname",
    });
    const stored = JSON.stringify(await storedConnection());
    assert.equal(stored.includes("refresh-secret"), false);
    assert.equal(stored.includes("not-a-real-signature"), false);
  });

  it("does not exchange the code when the state does not match, and keeps waiting", async () => {
    const { app, opened, tokenCalls, storedKey } = harness();
    await app.startConnection();
    await app.finishConnection({ code: "stolen-code", state: "someone-else" });
    await app.finishConnection({ code: "stolen-code" });
    assert.equal(tokenCalls.length, 0);
    assert.equal(app.view().connected, false);
    assert.equal(app.view().connecting, true);
    assert.equal(await storedKey(), undefined);
    const state = new URL(opened[0]!).searchParams.get("state") ?? "";
    await app.finishConnection({ code: "auth-code", state });
    assert.equal(tokenCalls.length, 1);
    assert.equal(app.view().connected, true);
  });

  it("keeps the Authorization Page address in the view while it waits, for a fallback link", async () => {
    const { app, opened } = harness();
    await app.startConnection();
    assert.equal(app.view().authorizeUrl, opened[0]);
    const state = new URL(opened[0]!).searchParams.get("state") ?? "";
    await app.finishConnection({ code: "auth-code", state });
    assert.equal(app.view().authorizeUrl, undefined);
  });

  it("goes back to not connected when the student presses 取消, and ignores a late callback", async () => {
    const { app, opened, tokenCalls } = harness();
    await app.startConnection();
    app.cancelConnection();
    assert.equal(app.view().connecting, undefined);
    assert.equal(app.view().connected, false);
    const state = new URL(opened[0]!).searchParams.get("state") ?? "";
    await app.finishConnection({ code: "auth-code", state });
    assert.equal(tokenCalls.length, 0);
    assert.equal(app.view().connected, false);
  });

  it("goes back to not connected after 10 minutes without a callback", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const { app, opened, tokenCalls } = harness();
      await app.startConnection();
      mock.timers.tick(10 * 60_000 - 1);
      assert.equal(app.view().connecting, true);
      mock.timers.tick(1);
      assert.equal(app.view().connecting, undefined);
      assert.equal(app.view().connected, false);
      const state = new URL(opened[0]!).searchParams.get("state") ?? "";
      await app.finishConnection({ code: "auth-code", state });
      assert.equal(tokenCalls.length, 0);
    } finally {
      mock.timers.reset();
    }
  });

  it("shows 連線已取消 when the Authorization Page sends back access_denied", async () => {
    const { app, opened, tokenCalls } = harness();
    await app.startConnection();
    const state = new URL(opened[0]!).searchParams.get("state") ?? "";
    await app.finishConnection({ error: "access_denied", state });
    assert.equal(tokenCalls.length, 0);
    assert.equal(app.view().connecting, undefined);
    assert.equal(app.view().connected, false);
    assert.equal(app.view().connectionError, "連線已取消");
    assert.match(renderPage(app.view()), /連線已取消/);
    await connect(app);
    assert.equal(app.view().connected, true);
    assert.equal(app.view().connectionError, undefined);
  });

  it("stays not connected and keeps no key when the token exchange fails", async () => {
    const { app, tokenCalls, storedKey } = harness(undefined, { exchangeError: new Error(`router said ${KEY}`) });
    await connect(app);
    assert.equal(tokenCalls.length, 1);
    assert.equal(app.view().connected, false);
    assert.equal(app.view().connecting, undefined);
    assert.equal(await storedKey(), undefined);
    assert.match(app.view().connectionError ?? "", /連線失敗/);
    assert.equal(JSON.stringify(app.view()).includes(KEY), false);
  });

  it("restores the connected state and the class name after VansPod restarts", async () => {
    const disk = persistentStorageFake();
    const first = harness(undefined, { storage: disk });
    await first.app.start();
    await connect(first.app, "Ada");
    const restarted = harness(undefined, { storage: disk });
    await restarted.app.start();
    const view = restarted.app.view();
    assert.equal(view.connected, true);
    assert.equal(view.courseTitle, "Demo");
    assert.equal(view.sessionTitle, "Week 1");
    assert.equal(view.displayName, "Ada");
    assert.equal(view.loginMethod, "nickname");
  });

  it("tells a nickname student to choose 暱稱 and type the same name on the Remote Agent", async () => {
    const h = harness(undefined, { device: createDeviceConnection({ url: "ws://127.0.0.1:1", device: "ALICE-LAPTOP", handle: async () => ({ ok: true, result: {} }) }) });
    await connect(h.app, "Alice");
    const html = renderRemoteAgentPage(h.app.view());
    assert.match(html, /請選暱稱，輸入 <b>Alice<\/b>/);
    assert.doesNotMatch(html, /請選 Google/);
  });

  it("tells a Google student to choose Google and sign in with the same account on the Remote Agent", async () => {
    const h = harness(undefined, { loginMethod: "google", device: createDeviceConnection({ url: "ws://127.0.0.1:1", device: "ALICE-LAPTOP", handle: async () => ({ ok: true, result: {} }) }) });
    await connect(h.app, "Alice Chen");
    const html = renderRemoteAgentPage(h.app.view());
    assert.match(html, /請選 Google，用同一個帳號登入/);
    assert.doesNotMatch(html, /請選暱稱/);
  });
});

describe("Copy Classroom API Key", () => {
  it("does not read or forward unreadable saved credentials after startup rejects the connection", async () => {
    const storage: ConnectionStorage = {
      async getConnection() { throw new Error(`unreadable ${KEY}`); },
      async setConnection() { throw new Error("unused"); },
      async clearConnection() {},
    };
    const h = harness(undefined, { storage });
    await h.app.start();
    await h.app.copyKey();
    await h.app.reloadAllowlist();
    assert.equal(h.app.view().canCopyKey, false);
    assert.equal(h.clipboardWrites(), 0);
    assert.equal(renderPage(h.app.view()).includes(KEY), false);
    await assert.rejects(h.app.forward({ client: "copilot", model: "later" }), /沒有上課模型/);
    assert.deepEqual(h.sent(), []);
    await h.app.forward({ client: "codex", model: "later" });
    assert.equal(h.sent().at(-1)?.target, "chatgpt");
    assert.equal(h.sent().at(-1)?.apiKey, undefined);
  });
  it("copies the stored key and tells the student not to share it", async () => {
    const { app, clipboard } = harness();
    await connect(app, "Ada");
    await app.copyKey();
    assert.equal(clipboard(), KEY);
    const view = app.view();
    assert.equal(
      view.notice,
      "已複製 Classroom API Key。請勿分享給不信任的人。",
    );
    assert.equal(view.detail, "Classroom API Key 已設定。");
    assert.equal(JSON.stringify(view).includes(KEY), false);
  });

  it("shows the copy notice on the next page only, so a refresh does not repeat it", async () => {
    const { app } = harness();
    await connect(app, "Ada");
    await app.copyKey();
    assert.equal(app.view().notice, "已複製 Classroom API Key。請勿分享給不信任的人。");
    const first = app.pageView();
    assert.equal(first.notice, "已複製 Classroom API Key。請勿分享給不信任的人。");
    assert.equal(first.connectionNotice, "已複製 Classroom API Key。請勿分享給不信任的人。");
    const refreshed = app.pageView();
    assert.equal(refreshed.notice, undefined);
    assert.equal(refreshed.connectionNotice, undefined);
    assert.equal(refreshed.canCopyKey, true);
    await app.copyKey();
    assert.equal(app.pageView().connectionNotice, "已複製 Classroom API Key。請勿分享給不信任的人。");
  });

  it("reports copy failure without echoing the key", async () => {
    const { app, clipboard, failClipboard } = harness();
    await connect(app, "Ada");
    failClipboard(new Error(`clipboard down ${KEY}`));
    await app.copyKey();
    assert.equal(clipboard(), "");
    const view = app.view();
    assert.equal(
      view.notice,
      "無法複製 Classroom API Key。請重新連線後再試。",
    );
    assert.equal(view.canCopyKey, true);
    assert.equal(view.classLabel, "Demo · Week 1");
    assert.equal(JSON.stringify(view).includes(KEY), false);
  });

  it("does not copy when the student is not connected", async () => {
    const { app, clipboard } = harness();
    await app.copyKey();
    assert.equal(clipboard(), "");
    assert.equal(
      app.view().notice,
      "無法複製 Classroom API Key。請重新連線後再試。",
    );
    assert.equal(app.view().canCopyKey, false);
  });
});

describe("Clear Classroom Connection", () => {
  for (const persistence of ["temporary", "persistent"] as const) {
    it(`clears the entire ${persistence} connection across restart while preserving client settings and the running proxy`, async () => {
      const retained = createConnectionStorage(createMemorySecureStorage());
      const storage: ConnectionStorage = {
        getConnection: () => retained.getConnection(),
        async setConnection(value) { await retained.setConnection(value); return { persistence }; },
        clearConnection: () => retained.clearConnection(),
      };
      const personalProvider = { name: "PersonalProvider", apiKey: "personal-key", models: [{ id: "personal-model" }] };
      const h = harness(undefined, { storage, codex: { personal: "codex-personal" }, claudeTerminal: { PERSONAL: "claude-personal" }, vsCode: { personal: "vscode-personal" }, providers: [personalProvider], async write() { throw new Error("Workspace MCP Config must remain untouched"); } });
      await connect(h.app, "Student");
      await h.app.start();
      await h.app.setSwitch("classroom");
      await h.app.clearConnection();
      const view = h.app.view();
      assert.equal(view.connected, false);
      assert.equal(view.classLabel, undefined);
      assert.equal(view.displayName, undefined);
      assert.equal(view.catalog, undefined);
      assert.equal(view.modelId, undefined);
      assert.equal(view.mode, "native");
      assert.equal(view.canCopyKey, false);
      assert.equal(h.modelOptions(), null);
      assert.equal(h.proxyStops(), 0);
      await h.app.copyKey();
      assert.equal(h.clipboardWrites(), 0);
      await h.app.forward({ client: "codex", model: "later" });
      assert.equal(h.sent().at(-1)?.target, "chatgpt");
      assert.equal(h.sent().at(-1)?.apiKey, undefined);
      await h.app.forward({ client: "claude", model: "later" });
      assert.equal(h.sent().at(-1)?.target, "claude.ai");
      assert.equal(h.sent().at(-1)?.apiKey, undefined);
      await assert.rejects(h.app.forward({ client: "copilot", model: "later" }), /沒有上課模型/);
      assert.equal(h.docs.codex.personal, "codex-personal");
      assert.equal(h.docs.claudeTerminal.PERSONAL, "claude-personal");
      assert.equal(h.docs.vsCode.personal, "vscode-personal");
      assert.deepEqual(h.copilotProviders().find(p => p.name === "PersonalProvider"), personalProvider);
      const restarted = harness(undefined, { storage });
      await restarted.app.start();
      assert.equal(restarted.app.view().connected, false);
      assert.equal(restarted.app.view().mode, "native");
      assert.equal(restarted.app.view().canCopyKey, false);
    });
  }
  it("stays disconnected and Native when client model restoration fails after credential deletion", async () => {
    let fail = false;
    const h = harness(undefined, { async setModelOptions(value) { if (fail && !value) throw new Error(`route failed ${KEY}`); } });
    await connect(h.app, "Student");
    await h.app.start();
    await h.app.setSwitch("classroom");
    fail = true;
    await h.app.clearConnection();
    const view = h.app.view();
    assert.equal(view.connected, false);
    assert.equal(view.mode, "native");
    assert.equal(view.canCopyKey, false);
    assert.equal(await h.storedConnection(), undefined);
    assert.match(view.notice ?? "", /已清除.*Native.*稍後/);
    assert.equal(renderPage(view).includes(KEY), false);
    await h.app.forward({ client: "codex", model: "later" });
    assert.equal(h.sent().at(-1)?.target, "chatgpt");
    assert.equal(h.sent().at(-1)?.apiKey, undefined);
  });
  it("reports failed persistent clear without hiding the retained identity or restart behavior", async () => {
    const retained = createConnectionStorage(createMemorySecureStorage());
    await retained.setConnection({ version: 2, apiKey: KEY, displayName: "Student", className: "Saved", sessionName: "Lesson", loginMethod: "nickname", mode: "classroom" });
    const storage: ConnectionStorage = {
      getConnection: () => retained.getConnection(),
      setConnection: connection => retained.setConnection(connection),
      async clearConnection() { throw new Error(`delete failed ${KEY}`); },
    };
    const h = harness(undefined, { storage });
    await h.app.start();
    const catalog = h.app.view().catalog;
    await h.app.clearConnection();
    const view = h.app.view();
    assert.equal(view.connected, true);
    assert.equal(view.classLabel, "Saved · Lesson");
    assert.equal(view.displayName, "Student");
    assert.equal(view.mode, "classroom");
    assert.deepEqual(view.catalog, catalog);
    assert.equal(view.canCopyKey, true);
    assert.match(view.notice ?? "", /無法清除.*重新啟動/);
    assert.equal(renderPage(view).includes(KEY), false);
    await h.app.copyKey();
    assert.equal(h.clipboard(), KEY);
    await h.app.forward({ client: "codex", model: "later" });
    assert.equal(h.sent().at(-1)?.apiKey, KEY);
    assert.equal(h.sent().at(-1)?.target, "router");
    const restarted = harness(undefined, { storage });
    await restarted.app.start();
    assert.equal(restarted.app.view().classLabel, "Saved · Lesson");
    assert.equal(restarted.app.view().mode, "classroom");
  });
  it("removes the copy entry and Class Label", async () => {
    const { app, storedKey, clipboardWrites } = harness();
    await connect(app, "Ada");
    await app.copyKey();
    assert.equal(clipboardWrites(), 1);
    await app.clearConnection();
    const view = app.view();
    assert.equal(view.connected, false);
    assert.equal(view.canCopyKey, false);
    assert.equal(view.classLabel, undefined);
    assert.equal(view.displayName, undefined);
    assert.equal(view.courseTitle, undefined);
    assert.equal(view.sessionTitle, undefined);
    assert.equal(view.notice, undefined);
    assert.equal(await storedKey(), undefined);
    assert.equal(view.catalog, undefined);
    assert.equal(JSON.stringify(view).includes(KEY), false);
    await app.copyKey();
    assert.equal(clipboardWrites(), 1);
    assert.equal(app.view().canCopyKey, false);
    assert.equal(JSON.stringify(app.view()).includes(KEY), false);
  });

  it("returns the switch to Native and drops the copy entry", async () => {
    const { app, storedKey, clipboardWrites } = harness();
    await connect(app, "Ada");
    await app.setSwitch("classroom");
    await app.clearConnection();
    const view = app.view();
    assert.equal(view.mode, "native");
    assert.equal(view.modelId, undefined);
    assert.equal(view.canCopyKey, false);
    assert.equal(view.classLabel, undefined);
    assert.equal(view.notice, undefined);
    assert.equal(await storedKey(), undefined);
    assert.equal(JSON.stringify(view).includes(KEY), false);
    await app.copyKey();
    assert.equal(clipboardWrites(), 0);
    await app.setSwitch("classroom");
    assert.equal(app.view().mode, "native");
  });
});

describe("Model Switch", () => {
  it("shows a model reminder only after a successful change, not startup or an unavailable switch", async () => {
    const { app } = harness();
    await app.start();
    assert.equal(app.view().modelRestart, undefined);
    await app.setSwitch("classroom");
    assert.equal(app.view().modelRestart, undefined);
    await connect(app, "Ada");
    assert.equal(app.view().modelRestart, undefined);
    await app.setSwitch("classroom");
    assert.deepEqual(app.view().modelRestart, ["codex", "claude"]);
  });
  it("uses one mode for both Codex and Claude Code, selecting the first returned id", async () => {
    const { app, modelKeys } = harness();
    await connect(app, "Ada");
    assert.equal(app.view().mode, "native");
    assert.deepEqual(modelKeys, [KEY]);
    await app.setSwitch("classroom");
    assert.deepEqual(modelKeys, [KEY]);
    const view = app.view();
    assert.equal(view.mode, "classroom");
    assert.equal(view.modelId, "second-looking-but-first");
    assert.equal("codex" in view, false);
    assert.equal("claude" in view, false);
    assert.equal(JSON.stringify(view).includes(KEY), false);
  });

  it("stays Native when the allowlist is explicitly empty", async () => {
    const { app, modelKeys } = harness(undefined, {
      async sessionModels() {
        return [];
      },
    });
    await connect(app, "Ada");
    await app.setSwitch("classroom");
    assert.equal(app.view().mode, "native");
    assert.equal(app.view().modelId, undefined);
    assert.deepEqual(modelKeys, [KEY]);
  });

  it("stays Native when there is no Classroom API Key", async () => {
    const { app, modelKeys } = harness();
    await app.setSwitch("classroom");
    assert.equal(app.view().mode, "native");
    assert.equal(app.view().modelId, undefined);
    assert.deepEqual(modelKeys, []);
  });

  it("returns to Native when the new session allowlist is explicitly empty", async () => {
    let call = 0;
    const { app } = harness(undefined, {
      async sessionModels() {
        call += 1;
        if (call === 1) {
          return ["second-looking-but-first", "later"];
        }
        return [];
      },
    });
    await connect(app, "Ada");
    await app.setSwitch("classroom");
    await connect(app, "Ada");
    assert.equal(app.view().mode, "native");
    assert.equal(app.view().modelId, undefined);
    assert.equal(JSON.stringify(app.view()).includes(KEY), false);
  });

  it("replaces the selected id with the new session's first id", async () => {
    let call = 0;
    const { app } = harness(undefined, {
      async sessionModels(apiKey) {
        assert.equal(apiKey, KEY);
        call += 1;
        if (call === 1) {
          return ["second-looking-but-first", "later"];
        }
        return ["fresh-session-first", "tail"];
      },
    });
    await connect(app, "Ada");
    await app.setSwitch("classroom");
    await connect(app, "Ada");
    assert.equal(app.view().mode, "classroom");
    assert.equal(app.view().modelId, "fresh-session-first");
  });

  it("sends an allowlist id the client picked and explicitly rejects foreign ids", async () => {
    const { app } = harness();
    await connect(app, "Ada");
    await app.start();
    await app.setSwitch("classroom");
    const picked = await app.forward({ client: "codex", model: "later" });
    assert.equal(picked.model, "later");
    await assert.rejects(
      app.forward({ client: "claude", model: "claude-incoming" }),
      /claude-incoming.*不在課堂允許清單/,
    );
    await app.forward({ client: "claude", model: "later" });
    assert.equal(app.view().notice, undefined);
  });

  it("keeps a client on an id that survives the new allowlist", async () => {
    let call = 0;
    const { app } = harness(undefined, {
      async sessionModels() {
        call += 1;
        if (call === 1) {
          return ["second-looking-but-first", "later"];
        }
        return ["fresh", "later", "second-looking-but-first"];
      },
    });
    await connect(app, "Ada");
    await app.start();
    await app.setSwitch("classroom");
    await app.forward({ client: "codex", model: "later" });
    await app.reloadAllowlist();
    assert.equal(app.view().notice, undefined);
    assert.equal(app.view().modelId, "fresh");
    const kept = await app.forward({ client: "codex", model: "later" });
    assert.equal(kept.model, "later");
  });

  it("rejects an id as soon as Reload removes it from the allowlist", async () => {
    let call = 0;
    const { app } = harness(undefined, {
      async sessionModels() {
        call += 1;
        if (call === 1) {
          return ["second-looking-but-first", "later"];
        }
        return ["fresh"];
      },
    });
    await connect(app, "Ada");
    await app.start();
    await app.setSwitch("classroom");
    await app.forward({ client: "codex", model: "later" });
    await app.reloadAllowlist();
    assert.equal(app.view().notice, undefined);
    assert.equal(app.view().modelId, "fresh");
    await app.reloadAllowlist();
    await assert.rejects(app.forward({ client: "codex", model: "later" }), /later.*不在課堂允許清單/);
    await app.forward({ client: "codex", model: "fresh" });
    await app.forward({ client: "claude", model: "fresh" });
    await app.forward({ client: "copilot", model: "fresh" });
    assert.equal(app.view().notice, undefined);
  });

  it("never substitutes invalid ids across Reload or mode switches", async () => {
    let call = 0;
    const { app } = harness(undefined, {
      async sessionModels() {
        call += 1;
        if (call === 1) {
          return ["second-looking-but-first", "later"];
        }
        return ["second-looking-but-first", "later", "extra"];
      },
    });
    await connect(app, "Ada");
    await app.start();
    await app.setSwitch("classroom");
    await assert.rejects(app.forward({ client: "codex", model: "gpt-incoming" }), /gpt-incoming.*不在課堂允許清單/);
    assert.equal(app.view().notice, undefined);
    await app.reloadAllowlist();
    assert.equal(app.view().notice, undefined);
    await assert.rejects(app.forward({ client: "claude", model: "gpt-incoming" }), /gpt-incoming.*不在課堂允許清單/);
    await app.setSwitch("native");
    assert.equal(app.view().notice, undefined);
    await app.setSwitch("classroom");
    const picked = await app.forward({ client: "codex", model: "later" });
    assert.equal(picked.model, "later");
  });

  it("keeps the previous Classroom id when reload throws", async () => {
    let fail = false;
    const { app } = harness(undefined, {
      async sessionModels() {
        if (fail) {
          throw new Error("refetch failed, template-fallback-id");
        }
        return ["second-looking-but-first", "later"];
      },
    });
    await connect(app, "Ada");
    await app.setSwitch("classroom");
    fail = true;
    await app.reloadAllowlist();
    const view = app.view();
    assert.equal(view.mode, "classroom");
    assert.equal(view.modelId, "second-looking-but-first");
    assert.equal(JSON.stringify(view).includes("template-fallback-id"), false);
  });

  it("does not keep a third-party base URL when returning to Native", async () => {
    const { app } = harness();
    await connect(app, "Ada");
    await app.setSwitch("classroom");
    await app.setSwitch("native");
    const view = app.view();
    assert.equal(view.mode, "native");
    assert.equal(view.modelId, undefined);
    assert.equal(view.connected, true);
    const serialized = JSON.stringify(view);
    assert.equal(serialized.includes("openai_base_url"), false);
    assert.equal(serialized.includes("ANTHROPIC_BASE_URL"), false);
    assert.equal(serialized.includes("http"), false);
    assert.equal(serialized.includes(KEY), false);
  });
});

describe("Course Catalog after redeem", () => {
  it("shows remote actions and snippets using the stored Classroom API Key", async () => {
    const { app, catalogKeys, storedKey, fileReads } = harness();
    await connect(app, "Ada");
    assert.deepEqual(catalogKeys, [KEY]);
    assert.equal(catalogKeys[0], await storedKey());
    const view = app.view();
    assert.equal(view.catalog?.source, "remote");
    assert.deepEqual(view.catalog?.actions, [
      {
        id: "demo",
        title: "安裝 demo",
        kind: "package",
        description: "從課堂清單安裝",
        command: "uv add demo",
      },
    ]);
    assert.deepEqual(view.catalog?.snippets, [
      {
        id: "stub",
        title: "骨架",
        pasteHint: "main.py",
        body: "print(1)\n",
      },
    ]);
    assert.equal(view.catalog?.localNote, undefined);
    assert.equal(fileReads.length, 0);
    assert.equal(JSON.stringify(view).includes(KEY), false);
  });

  it("keeps snippet body whitespace and does not read a project file", async () => {
    const { app, fileReads } = harness(undefined, {
      catalogYaml: `
actions:
  - id: demo
    title: Demo
    kind: skill
    command: echo hi
snippets:
  - id: stub
    title: 骨架
    paste_hint: mcp_client.py
    body: "  keep  \\n"
`,
    });
    await connect(app, "Ada");
    const snippet = app.view().catalog?.snippets?.[0];
    assert.equal(snippet?.body, "  keep  \n");
    assert.equal(snippet?.pasteHint, "mcp_client.py");
    assert.equal(fileReads.length, 0);
    assert.equal(JSON.stringify(app.view()).includes(KEY), false);
  });

  it("omits the snippet region when snippets are missing or empty", async () => {
    const missing = harness(undefined, {
      catalogYaml: `
actions:
  - id: demo
    title: Demo
    kind: skill
    command: echo hi
`,
    });
    await connect(missing.app, "Ada");
    assert.equal(missing.app.view().catalog?.actions.length, 1);
    assert.equal(missing.app.view().catalog?.snippets, undefined);
    assert.equal(
      Object.hasOwn(missing.app.view().catalog ?? {}, "snippets"),
      false,
    );

    const empty = harness(undefined, {
      catalogYaml: "actions: []\nsnippets: []\n",
    });
    await connect(empty.app, "Ada");
    assert.deepEqual(empty.app.view().catalog?.actions, []);
    assert.equal(empty.app.view().catalog?.snippets, undefined);
    assert.equal(
      Object.hasOwn(empty.app.view().catalog ?? {}, "snippets"),
      false,
    );
  });

  it("keeps an empty remote action list and does not read the local file", async () => {
    const { app, fileReads } = harness(undefined, {
      catalogYaml: "actions: []\n",
      files: {
        "D:\\lesson": `
actions:
  - id: local
    title: Should Not Load
    kind: skill
    command: echo local
`,
      },
    });
    await connect(app, "Ada");
    await app.setProjectFolder("D:\\lesson");
    const view = app.view();
    assert.equal(view.catalog?.source, "remote");
    assert.deepEqual(view.catalog?.actions, []);
    assert.equal(view.catalog?.snippets, undefined);
    assert.equal(view.catalog?.localNote, undefined);
    assert.equal(JSON.stringify(view).includes("Should Not Load"), false);
    assert.deepEqual(fileReads, []);
  });

  it("reads classroom-installs.yaml when remote fetch throws and a Project Folder is set", async () => {
    const { app, fileReads } = harness(undefined, {
      catalogError: new Error("network down"),
      files: {
        "D:\\lesson": `
actions:
  - id: local
    title: 本機動作
    kind: mcp
    command: echo local
`,
      },
    });
    await app.setProjectFolder("D:\\lesson");
    await connect(app, "Ada");
    const view = app.view();
    assert.equal(view.catalog?.source, "local");
    assert.equal(view.catalog?.localNote, "這是本機清單。");
    assert.equal(view.catalog?.actions[0]?.title, "本機動作");
    assert.equal(view.catalog?.actions[0]?.kind, "mcp");
    assert.equal(view.catalog?.snippets, undefined);
    assert.equal(view.installAvailable, true);
    assert.deepEqual(fileReads, ["D:\\lesson"]);
    assert.equal(JSON.stringify(view).includes(KEY), false);
  });

  it("reads the local file when the remote body has no YAML string", async () => {
    const { app, fileReads } = harness(undefined, {
      catalogBody: { course_catalog_yaml: null },
      files: {
        "D:\\lesson": `
actions:
  - id: local
    title: 本機動作
    kind: skill
    command: echo local
`,
      },
    });
    await app.setProjectFolder("D:\\lesson");
    await connect(app, "Ada");
    assert.equal(app.view().catalog?.source, "local");
    assert.equal(app.view().catalog?.localNote, "這是本機清單。");
    assert.equal(app.view().catalog?.actions[0]?.title, "本機動作");
    assert.deepEqual(fileReads, ["D:\\lesson"]);
  });

  it("falls back to the local file when the remote catalog is illegal", async () => {
    const { app, fileReads } = harness(undefined, {
      catalogYaml: `
actions:
  - id: partial
    title: Partial Action
    kind: skill
    command: echo hi
snippets:
  - id: stub
    title: A
    body: a
  - id: stub
    title: B
    body: b
`,
      files: {
        "D:\\lesson": `
actions:
  - id: local
    title: Local Only
    kind: skill
    command: echo local
`,
      },
    });
    await app.setProjectFolder("D:\\lesson");
    await connect(app, "Ada");
    const view = app.view();
    assert.equal(view.connected, true);
    assert.equal(view.catalog?.source, "local");
    assert.equal(view.catalog?.localNote, "這是本機清單。");
    assert.equal(view.catalog?.actions[0]?.title, "Local Only");
    assert.equal(view.catalogError, undefined);
    assert.equal(JSON.stringify(view).includes("Partial Action"), false);
    assert.deepEqual(fileReads, ["D:\\lesson"]);
  });

  it("fails the whole catalog when the remote and local files are both illegal", async () => {
    const { app } = harness(undefined, {
      catalogYaml: `
actions:
  - id: partial
    title: Partial Action
    kind: nope
    command: echo hi
`,
      files: {
        "D:\\lesson": `
actions:
  - id: local
    title: Local Partial
    kind: skill
    command: echo local
snippets:
  - id: stub
    title: A
    body: a
  - id: stub
    title: B
    body: b
`,
      },
    });
    await app.setProjectFolder("D:\\lesson");
    await connect(app, "Ada");
    const view = app.view();
    assert.equal(view.catalog, undefined);
    assert.equal(typeof view.catalogError, "string");
    assert.equal(JSON.stringify(view).includes("Partial Action"), false);
    assert.equal(JSON.stringify(view).includes("Local Partial"), false);
  });

  it("fails the whole catalog when the remote YAML does not parse and the local file is missing", async () => {
    const { app, fileReads } = harness(undefined, {
      catalogYaml: "[\n",
      files: {},
    });
    await app.setProjectFolder("D:\\lesson");
    await connect(app, "Ada");
    const view = app.view();
    assert.equal(view.catalog, undefined);
    assert.equal(view.catalogError, "找不到 classroom-installs.yaml");
    assert.equal(JSON.stringify(view).includes("actions"), false);
    assert.deepEqual(fileReads, ["D:\\lesson"]);
  });

  it("reads the local file when the remote YAML string is empty", async () => {
    const { app, fileReads } = harness(undefined, {
      catalogYaml: "",
      files: {
        "D:\\lesson": `
actions:
  - id: local
    title: Local Only
    kind: skill
    command: echo local
`,
      },
    });
    await app.setProjectFolder("D:\\lesson");
    await connect(app, "Ada");
    assert.equal(app.view().catalog?.source, "local");
    assert.equal(app.view().catalog?.actions[0]?.title, "Local Only");
    assert.equal(app.view().catalog?.localNote, "這是本機清單。");
    assert.deepEqual(fileReads, ["D:\\lesson"]);
  });

  it("reloadCatalog fetches the remote catalog again after a held remote list", async () => {
    let yaml = "actions: []\n";
    const { app, fileReads, catalogKeys } = harness(undefined, {
      get catalogYaml() {
        return yaml;
      },
      files: {
        "D:\\lesson": `
actions:
  - id: local
    title: Local Only
    kind: skill
    command: echo local
`,
      },
    });
    await app.setProjectFolder("D:\\lesson");
    await connect(app, "Ada");
    assert.equal(app.view().catalog?.source, "remote");
    assert.deepEqual(app.view().catalog?.actions, []);
    assert.deepEqual(fileReads, []);
    yaml = `
actions:
  - id: next
    title: Reloaded
    kind: package
    command: echo next
`;
    await app.setProjectFolder("D:\\other");
    assert.equal(app.view().projectFolder, "D:\\other");
    assert.equal(app.view().catalog?.source, "remote");
    assert.deepEqual(app.view().catalog?.actions, []);
    await app.reloadCatalog();
    assert.equal(app.view().catalog?.source, "remote");
    assert.equal(app.view().catalog?.actions[0]?.title, "Reloaded");
    assert.equal(app.view().catalog?.localNote, undefined);
    assert.deepEqual(fileReads, []);
    assert.equal(catalogKeys.length, 2);
    assert.equal(JSON.stringify(app.view()).includes(KEY), false);
  });

  it("loads the remote catalog without a Project Folder and does not read a local file", async () => {
    const { app, fileReads } = harness(undefined, {
      files: {
        "D:\\lesson": `
actions:
  - id: local
    title: Local Only
    kind: skill
    command: echo local
`,
      },
    });
    await connect(app, "Ada");
    const view = app.view();
    assert.equal(view.catalog?.source, "remote");
    assert.equal(view.catalog?.actions[0]?.title, "安裝 demo");
    assert.equal(view.projectFolder, undefined);
    assert.equal(view.installAvailable, false);
    assert.equal(view.installNotice, "尚未指定專案資料夾，安裝不可用。");
    assert.deepEqual(fileReads, []);
    assert.equal(JSON.stringify(view).includes(KEY), false);
  });

  it("does not read a local file when remote fetch throws and no Project Folder is set", async () => {
    const { app, fileReads } = harness(undefined, {
      catalogError: new Error("network down"),
      files: {
        "D:\\somewhere": `
actions:
  - id: local
    title: Local Only
    kind: skill
    command: echo local
`,
      },
    });
    await connect(app, "Ada");
    const view = app.view();
    assert.equal(view.connected, true);
    assert.equal(view.catalog, undefined);
    assert.equal(view.installAvailable, false);
    assert.equal(view.installNotice, "尚未指定專案資料夾，安裝不可用。");
    assert.equal(JSON.stringify(view).includes("Local Only"), false);
    assert.deepEqual(fileReads, []);
  });

  it("replaces the Project Folder and reads the new local list", async () => {
    const { app, fileReads } = harness(undefined, {
      catalogError: new Error("network down"),
      files: {
        "D:\\one": `
actions:
  - id: a
    title: From A
    kind: package
    command: echo a
`,
        "D:\\two": `
actions:
  - id: b
    title: From B
    kind: skill
    command: echo b
`,
      },
    });
    await app.setProjectFolder("D:\\one");
    await connect(app, "Ada");
    assert.equal(app.view().catalog?.actions[0]?.title, "From A");
    await app.setProjectFolder("  D:\\two  ");
    const view = app.view();
    assert.equal(view.projectFolder, "D:\\two");
    assert.equal(view.catalog?.source, "local");
    assert.equal(view.catalog?.localNote, "這是本機清單。");
    assert.equal(view.catalog?.actions[0]?.title, "From B");
    assert.equal(JSON.stringify(view).includes("From A"), false);
    assert.deepEqual(fileReads, ["D:\\one", "D:\\two"]);
  });
});

describe.skip("retired combined route addresses", () => {
  it("keeps Codex on its personal route at startup and switches routes with the model mode", async () => {
    const { app, docs } = harness(undefined, {
      codex: { trust: "always", mcp: { server: "local" }, model: "kept" },
    });
    await app.start();
    assert.equal(docs.codex.openai_base_url, undefined);
    await connect(app, "Ada");
    await app.setSwitch("classroom");
    assert.equal(docs.codex.openai_base_url, `${PROXY}/v1`);
    await app.setSwitch("native");
    assert.equal(docs.codex.openai_base_url, undefined);
    assert.equal(docs.codex.trust, "always");
    assert.deepEqual(docs.codex.mcp, { server: "local" });
    assert.equal(docs.codex.model, "kept");
    assert.equal(JSON.stringify(app.view()).includes(KEY), false);
  });

  it("points both Claude ANTHROPIC_BASE_URL fields at the proxy and leaves API key fields alone", async () => {
    const { app, docs } = harness(undefined, {
      claudeTerminal: {
        ANTHROPIC_API_KEY: "sk-ant-keep",
        apiKey: "keep-api",
        CUSTOM_API_KEY: "keep-custom",
        theme: "dark",
      },
      vsCode: {
        "claudeCode.environmentVariables": [
          { name: "ANTHROPIC_API_KEY", value: "sk-ant-keep" },
          { name: "OTHER", value: "stay" },
        ],
        apiKey: "keep-api",
        EDITOR_API_KEY: "keep-editor",
      },
    });
    await app.start();
    await connect(app, "Ada");
    await app.setSwitch("classroom", "claude");
    assert.equal(docs.claudeTerminal.ANTHROPIC_BASE_URL, PROXY);
    assert.equal(docs.claudeTerminal.ANTHROPIC_API_KEY, "sk-ant-keep");
    assert.equal(docs.claudeTerminal.apiKey, "keep-api");
    assert.equal(docs.claudeTerminal.CUSTOM_API_KEY, "keep-custom");
    assert.equal(docs.claudeTerminal.theme, "dark");
    assert.deepEqual(docs.vsCode["claudeCode.environmentVariables"], [
      { name: "ANTHROPIC_API_KEY", value: "sk-ant-keep" },
      { name: "OTHER", value: "stay" },
      { name: "ANTHROPIC_BASE_URL", value: PROXY },
    ]);
    assert.equal(docs.vsCode.apiKey, "keep-api");
    assert.equal(docs.vsCode.EDITOR_API_KEY, "keep-editor");
    assert.equal(Object.hasOwn(docs.claudeTerminal, "ANTHROPIC_AUTH_TOKEN"), false);
    assert.equal(JSON.stringify(app.view()).includes(KEY), false);
    assert.equal(JSON.stringify(docs).includes("sk-ant-keep"), true);
  });

  it("keeps other VS Code environment map entries when setting ANTHROPIC_BASE_URL", async () => {
    const { app, docs } = harness(undefined, {
      vsCode: {
        "claudeCode.environmentVariables": {
          OTHER: "stay",
          ANTHROPIC_API_KEY: "sk-ant-keep",
        },
        "editor.fontSize": 14,
      },
    });
    await app.start();
    await connect(app, "Ada");
    await app.setSwitch("classroom", "claude");
    assert.deepEqual(docs.vsCode["claudeCode.environmentVariables"], {
      OTHER: "stay",
      ANTHROPIC_API_KEY: "sk-ant-keep",
      ANTHROPIC_BASE_URL: PROXY,
    });
    assert.equal(docs.vsCode["editor.fontSize"], 14);
  });

  it("names the previous host and leaves the key out of the view", async () => {
    const previous = "https://user:secret@old.example/v1?key=vcr_sk_secret";
    const { app, docs } = harness(undefined, {
      codex: { openai_base_url: previous, trust: "always" },
    });
    await app.start();
    const notice = app.view().notice ?? "";
    assert.equal(notice.includes("old.example"), true);
    assert.equal(notice.includes("secret"), false);
    assert.equal(notice.includes("vcr_sk"), false);
    assert.equal(notice.includes("user:"), false);
    const viewText = JSON.stringify(app.view());
    assert.equal(viewText.includes("secret"), false);
    assert.equal(viewText.includes("vcr_sk"), false);
    assert.equal(viewText.includes(KEY), false);
    assert.equal(docs.codex.openai_base_url, previous);
    assert.equal(docs.codex.trust, "always");
  });

  it("asks the student to fully quit Codex and Claude Code the first time a route is written", async () => {
    const { app } = harness();
    await app.start();
    assert.deepEqual(app.view().mustRestart, ["codex", "claude", "vscode"]);
    assert.equal(JSON.stringify(app.view()).includes(KEY), false);
  });

  it("restores a custom personal Codex route while the proxy remains running", async () => {
    const { app, docs, routeWrites } = harness(undefined, { codex: { openai_base_url: "https://personal.example/v1" } });
    await connect(app, "Ada");
    await app.start();
    const writes = { ...routeWrites };
    await app.setSwitch("classroom");
    assert.equal(docs.codex.openai_base_url, `${PROXY}/v1`);
    assert.equal(app.view().mode, "classroom");
    assert.equal(app.view().modelId, "second-looking-but-first");
    await app.setSwitch("native");
    assert.equal(app.view().mode, "native");
    assert.equal(app.view().modelId, undefined);
    assert.equal(docs.codex.openai_base_url, "https://personal.example/v1");
    assert.deepEqual(routeWrites, { ...writes, codex: writes.codex + 2, claudeTerminal: writes.claudeTerminal + 2, vsCode: writes.vsCode + 2 });
    assert.equal(JSON.stringify(app.view()).includes(KEY), false);
  });

  it("preserves the personal Codex address when stopping and preserves personal Claude routes", async () => {
    const previous = "https://user:secret@old.example/v1?key=vcr_sk_secret";
    const { app, docs, proxyStops } = harness(undefined, {
      codex: {
        openai_base_url: previous,
        trust: "always",
        mcp: { server: "local" },
      },
      claudeTerminal: {
        ANTHROPIC_BASE_URL: "https://claude.example",
        theme: "dark",
        ANTHROPIC_API_KEY: "sk-ant-keep",
      },
      vsCode: {
        "claudeCode.environmentVariables": [
          { name: "OTHER", value: "stay" },
          { name: "ANTHROPIC_BASE_URL", value: "https://claude.example" },
        ],
        "editor.fontSize": 14,
      },
    });
    await app.start();
    await app.stop();
    assert.equal(proxyStops(), 1);
    assert.equal(docs.codex.openai_base_url, previous);
    assert.equal(docs.codex.trust, "always");
    assert.deepEqual(docs.codex.mcp, { server: "local" });
    assert.equal(docs.claudeTerminal.ANTHROPIC_BASE_URL, "https://claude.example");
    assert.equal(docs.claudeTerminal.theme, "dark");
    assert.equal(docs.claudeTerminal.ANTHROPIC_API_KEY, "sk-ant-keep");
    assert.deepEqual(docs.vsCode["claudeCode.environmentVariables"], [
      { name: "OTHER", value: "stay" },
      { name: "ANTHROPIC_BASE_URL", value: "https://claude.example" },
    ]);
    assert.equal(docs.vsCode["editor.fontSize"], 14);
    const written = JSON.stringify(docs);
    assert.equal(written.includes(previous), true);
    assert.equal(written.includes("old.example"), true);
    assert.equal(written.includes("claude.example"), true);
    assert.equal(written.includes("secret"), true);
    assert.equal(JSON.stringify(app.view()).includes(KEY), false);
  });

  it("points the routes at the proxy again after stop and keeps the stored switch", async () => {
    const { app, docs, proxyStarts, proxyStops } = harness();
    await connect(app, "Ada");
    await app.setSwitch("classroom");
    await app.start();
    await app.stop();
    await app.start();
    assert.equal(proxyStops(), 1);
    assert.equal(proxyStarts(), 2);
    assert.equal(docs.codex.openai_base_url, `${PROXY}/v1`);
    assert.equal(docs.claudeTerminal.ANTHROPIC_BASE_URL, PROXY);
    assert.deepEqual(docs.vsCode["claudeCode.environmentVariables"], [
      { name: "ANTHROPIC_BASE_URL", value: PROXY },
    ]);
    assert.equal(app.view().mode, "classroom");
    assert.equal(app.view().modelId, "second-looking-but-first");
    assert.deepEqual(app.view().mustRestart, ["codex", "claude", "vscode"]);
    assert.equal(JSON.stringify(app.view()).includes(KEY), false);
  });

  it("preserves personal ANTHROPIC_BASE_URL in a VS Code environment map", async () => {
    const { app, docs } = harness(undefined, {
      vsCode: {
        "claudeCode.environmentVariables": {
          OTHER: "stay",
          ANTHROPIC_BASE_URL: "https://claude.example",
          ANTHROPIC_API_KEY: "sk-ant-keep",
        },
      },
    });
    await app.start();
    await app.stop();
    assert.deepEqual(docs.vsCode["claudeCode.environmentVariables"], {
      OTHER: "stay",
      ANTHROPIC_BASE_URL: "https://claude.example",
      ANTHROPIC_API_KEY: "sk-ant-keep",
    });
    assert.equal(JSON.stringify(docs).includes("claude.example"), true);
  });
});

describe("confirm one catalog command", () => {
  it("marks only the successful action as installed in its project folder", async () => {
    const { app } = harness(undefined, {
      catalogYaml: `actions:
  - id: first
    title: First
    kind: package
    command: echo installed
  - id: second
    title: Second
    kind: package
    command: echo installed
`,
    });
    await app.setProjectFolder("D:\\lesson");
    await connect(app, "Ada");
    assert.deepEqual(app.view().installedActionIds, []);
    app.prepare("first");
    await app.confirm();
    assert.deepEqual(app.view().installedActionIds, ["first"]);
    assert.equal((renderPage(app.view()).match(/class="install-card installed"/g) ?? []).length, 1);
    assert.match(renderPage(app.view()), /<button type="submit" class="quiet"[^>]*>重新安裝<\/button>/);
    assert.doesNotMatch(renderPage(app.view()), /installed-tag/);
    await app.setProjectFolder("D:\\other");
    assert.deepEqual(app.view().installedActionIds, []);
    assert.doesNotMatch(renderPage(app.view()), /class="install-card installed"/);
    await app.setProjectFolder("D:\\lesson");
    assert.deepEqual(app.view().installedActionIds, ["first"]);
  });

  it("does not mark a failed or canceled installation as installed", async () => {
    const { app } = harness(undefined, { runExitCode: 1 });
    await app.setProjectFolder("D:\\lesson");
    await connect(app, "Ada");
    app.prepare("demo");
    app.cancel();
    assert.deepEqual(app.view().installedActionIds, []);
    app.prepare("demo");
    await app.confirm();
    assert.deepEqual(app.view().installedActionIds, []);
    assert.doesNotMatch(renderPage(app.view()), /class="install-card installed"/);
  });
  it("marks nonzero command exits as failed even when the runner resolves", async () => {
    const { app } = harness(undefined, {
      run: async () => "dependency failed\n",
      runExitCode: 7,
    });
    await app.setProjectFolder("D:\\lesson");
    await connect(app, "Ada");
    app.prepare("demo");
    await app.confirm();
    assert.equal(app.view().commandSucceeded, false);
    assert.equal(app.view().commandOutput, "dependency failed\n");
    app.prepare("demo");
    assert.equal(app.view().commandSucceeded, undefined);
  });
  it("publishes partial output while installing and clears the dialog when done", async () => {
    let finish!: (output: string) => void;
    let publish!: (output: string) => void;
    const waiting = new Promise<string>((resolve) => { finish = resolve; });
    const { app } = harness(undefined, {
      run: async (_cwd, _command, onOutput) => {
        publish = onOutput!;
        return waiting;
      },
    });
    await app.setProjectFolder("D:\\lesson");
    await connect(app, "Ada");
    app.prepare("demo");
    const installing = app.confirm();
    publish("Downloading demo…\n");
    assert.equal(app.view().commandRunning, true);
    assert.equal(app.view().commandOutput, "Downloading demo…\n");
    publish("Downloading demo…\nInstalling…\n");
    assert.equal(app.view().commandOutput, "Downloading demo…\nInstalling…\n");
    finish("Installed 1 package\n");
    await installing;
    assert.equal(app.view().commandRunning, false);
    assert.equal(app.view().pendingCommand, undefined);
    assert.equal(app.view().commandOutput, "Installed 1 package\n");
    assert.equal(app.view().commandSucceeded, true);
  });
  it("closes the confirmation dialog after installation and keeps the output", async () => {
    const { app, runCalls } = harness(undefined, {
      run: async () => "Installed 1 package\n",
    });
    await app.setProjectFolder("D:\\lesson");
    await connect(app, "Ada");
    app.prepare("demo");
    assert.match(renderPage(app.view()), /class="confirm-dialog"/);
    await app.confirm();
    assert.doesNotMatch(renderPage(app.view()), /class="confirm-dialog"/);
    assert.equal(app.view().pendingCommand, undefined);
    assert.equal(app.view().commandOutput, "Installed 1 package\n");
    await app.confirm();
    assert.equal(runCalls.length, 1);
    app.prepare("demo");
    assert.match(renderPage(app.view()), /class="confirm-dialog"/);
  });

  it("prepare puts that action's full command on the view and does not run it", async () => {
    const { app, runCalls } = harness();
    await connect(app, "Ada");
    app.prepare("demo");
    assert.equal(app.view().pendingCommand, undefined);
    const blocked = renderPage(app.view());
    assert.match(blocked, /尚未選擇安裝位置/);
    assert.match(blocked, /<button type="submit" disabled>安裝<\/button>/);
    await app.setProjectFolder("D:\\lesson");
    app.prepare("demo");
    const view = app.view();
    assert.equal(view.pendingCommand, "uv add demo");
    assert.equal(view.commandRunning, false);
    assert.equal(runCalls.length, 0);
    assert.equal(JSON.stringify(view).includes(KEY), false);
    const ready = renderPage(view);
    assert.match(ready, /class="confirm-dialog"/);
    assert.equal(ready.includes("尚未選擇安裝位置"), false);
  });

  it("confirm runs the pending command", async () => {
    const { app, runCalls } = harness();
    await app.setProjectFolder("D:\\lesson");
    await connect(app, "Ada");
    app.prepare("demo");
    await app.confirm();
    assert.equal(runCalls.length, 1);
    assert.equal(JSON.stringify(app.view()).includes(KEY), false);
  });

  it("keeps an execution failure visible after closing the confirmation dialog", async () => {
    const { app } = harness(undefined, {
      run: async () => { throw new Error("runner failed"); },
    });
    await app.setProjectFolder("D:\\lesson");
    await connect(app, "Ada");
    app.prepare("demo");
    await app.confirm();
    const view = app.view();
    assert.equal(view.pendingCommand, undefined);
    assert.equal(view.commandRunning, false);
    assert.equal(view.commandOutput, "指令執行失敗。");
    assert.equal(view.commandSucceeded, false);
    assert.doesNotMatch(renderPage(view), /class="confirm-dialog"/);
    assert.match(renderPage(view), /指令執行失敗。/);
  });

  it("cancel clears the pending command and does not run it", async () => {
    const { app, runCalls } = harness();
    await app.setProjectFolder("D:\\lesson");
    await connect(app, "Ada");
    app.prepare("demo");
    app.cancel();
    assert.equal(app.view().pendingCommand, undefined);
    await app.confirm();
    assert.equal(runCalls.length, 0);
    assert.equal(JSON.stringify(app.view()).includes(KEY), false);
  });

  it("runs in the Project Folder with the catalog command unchanged", async () => {
    const { app, runCalls } = harness(undefined, {
      catalogYaml: `
actions:
  - id: spaced
    title: Spaced
    kind: package
    command: "echo hello  world"
`,
    });
    await app.setProjectFolder("D:\\lesson");
    await connect(app, "Ada");
    app.prepare("spaced");
    await app.confirm();
    assert.deepEqual(runCalls, [
      { cwd: "D:\\lesson", command: "echo hello  world" },
    ]);
    assert.equal(JSON.stringify(app.view()).includes(KEY), false);
  });

  it("shows the runner output on the view", async () => {
    const { app } = harness(undefined, {
      run: async () => "printed-by-runner\n",
    });
    await app.setProjectFolder("D:\\lesson");
    await connect(app, "Ada");
    app.prepare("demo");
    await app.confirm();
    const view = app.view();
    assert.equal(view.commandOutput, "printed-by-runner\n");
    assert.equal(view.commandRunning, false);
    assert.equal(JSON.stringify(view).includes(KEY), false);
  });

  it("does not run when no Project Folder is set", async () => {
    const { app, runCalls } = harness();
    await connect(app, "Ada");
    app.prepare("demo");
    await app.confirm();
    assert.equal(runCalls.length, 0);
    assert.equal(app.view().pendingCommand, undefined);
    assert.equal(app.view().commandOutput, undefined);
    assert.equal(JSON.stringify(app.view()).includes(KEY), false);
  });

  it("rejects a folder change and a second command while one is running", async () => {
    let release: (value: string) => void = () => {};
    const gate = new Promise<string>((resolve) => {
      release = resolve;
    });
    const { app, runCalls, fileReads } = harness(undefined, {
      catalogYaml: `
actions:
  - id: first
    title: First
    kind: skill
    command: echo first
  - id: second
    title: Second
    kind: skill
    command: echo second
`,
      files: {
        "D:\\other": `
actions:
  - id: other
    title: Other
    kind: skill
    command: echo other
`,
      },
      run: async () => gate,
    });
    await app.setProjectFolder("D:\\lesson");
    await connect(app, "Ada");
    app.prepare("first");
    const running = app.confirm();
    assert.equal(runCalls.length, 1);
    assert.equal(app.view().commandRunning, true);
    await app.setSwitch("classroom");
    assert.equal(app.view().mode, "classroom");
    assert.equal(app.view().modelId, "second-looking-but-first");
    assert.equal(app.view().commandRunning, true);
    await app.setSwitch("native");
    assert.equal(app.view().mode, "native");
    assert.equal(app.view().commandRunning, true);
    await app.setProjectFolder("D:\\other");
    assert.equal(app.view().projectFolder, "D:\\lesson");
    assert.deepEqual(fileReads, []);
    app.prepare("second");
    await app.confirm();
    assert.equal(runCalls.length, 1);
    assert.equal(app.view().pendingCommand, "echo first");
    release("still first\n");
    await running;
    const view = app.view();
    assert.equal(view.commandOutput, "still first\n");
    assert.equal(view.commandRunning, false);
    assert.equal(view.projectFolder, "D:\\lesson");
    assert.equal(JSON.stringify(view).includes(KEY), false);
  });

  it("runs an mcp action as that catalog command and does not write a config file", async () => {
    const writes: { path: string; contents: string }[] = [];
    const command =
      "uvx --from git+https://github.com/mz038197/peas-agent-mcp.git add-vans-mcp";
    const { app, runCalls } = harness(undefined, {
      catalogYaml: `
actions:
  - id: add-vans-mcp
    title: 安裝 MCP
    kind: mcp
    command: "${command}"
`,
      write: async (path, contents) => {
        writes.push({ path, contents });
      },
    });
    await app.setProjectFolder("D:\\lesson");
    await connect(app, "Ada");
    app.prepare("add-vans-mcp");
    assert.equal(runCalls.length, 0);
    await app.confirm();
    assert.deepEqual(runCalls, [{ cwd: "D:\\lesson", command }]);
    assert.deepEqual(writes, []);
    assert.equal(JSON.stringify(app.view()).includes(KEY), false);
  });
});

describe("environment tools", () => {
  const ready = (version: string): ToolReadiness => ({ readiness: "ready", version });

  it("lists every development tool with its Environment Tool Readiness, version, and reason", async () => {
    const asked: string[] = [];
    const { app } = harness(undefined, {
      async probe(tool) {
        asked.push(tool);
        if (tool === "uv") return ready("uv 0.5.1");
        if (tool === "node") return { readiness: "needsRepair", version: "v25.0.0", reason: "需要 Node.js LTS，且 npm 必須可正常執行" };
        return { readiness: "missing", reason: `找不到 ${tool}` };
      },
    });
    await app.checkEnvironment();
    const view = app.view();
    assert.deepEqual(view.tools, [
      { id: "uv", label: "uv", readiness: "ready", version: "uv 0.5.1", selected: false },
      { id: "git", label: "git", readiness: "missing", reason: "找不到 git", selected: true },
      { id: "node", label: "Node.js", readiness: "needsRepair", version: "v25.0.0", reason: "需要 Node.js LTS，且 npm 必須可正常執行", selected: true },
      { id: "pwsh", label: "PowerShell 7", readiness: "missing", reason: "找不到 pwsh", selected: true },
      { id: "vscode", label: "VS Code", readiness: "missing", reason: "找不到 vscode", selected: true },
      { id: "gh", label: "GitHub CLI", readiness: "missing", reason: "找不到 gh", selected: true },
    ]);
    assert.deepEqual(asked, ["uv", "git", "node", "pwsh", "vscode", "gh"]);
    assert.equal(JSON.stringify(view).includes(KEY), false);
  });

  it("treats a probe that throws as not installed", async () => {
    const { app } = harness(undefined, { async probe() { throw new Error("boom"); } });
    await app.checkEnvironment();
    assert.ok(app.view().tools.every((tool) => tool.readiness === "missing"));
  });

  it("installs a subset in list order after one confirm, without a Project Folder", async () => {
    const { app, installCalls } = harness(undefined, { probe: async (tool) => ready(tool) });
    app.selectEnvironment(["node", "uv"]);
    await app.confirmEnvironment();
    assert.deepEqual(installCalls, ["uv", "node"]);
    assert.equal(app.view().projectFolder, undefined);
    assert.equal(JSON.stringify(app.view()).includes(KEY), false);
  });

  it("checks Environment Tool Readiness once in the background on start, showing each tool as checking until its result is in", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const { app, probeCalls } = harness(undefined, {
      async probe(tool) { await gate; return tool === "uv" ? ready("uv 0.5.1") : { readiness: "missing" }; },
    });
    assert.ok(app.view().tools.every((tool) => tool.readiness === "checking"));
    await app.start();
    assert.deepEqual(probeCalls, ["uv", "git", "node", "pwsh", "vscode", "gh"]);
    assert.ok(app.view().tools.every((tool) => tool.readiness === "checking"));
    release();
    await app.checkEnvironment();
    assert.deepEqual(probeCalls, ["uv", "git", "node", "pwsh", "vscode", "gh"]);
    assert.deepEqual(app.view().tools.map((tool) => tool.readiness), ["ready", "missing", "missing", "missing", "missing", "missing"]);
    await app.stop();
    await app.start();
    assert.equal(probeCalls.length, 6);
    await app.stop();
  });

  it("starts the background Environment Tool Readiness check only after client detection, so startup does not compete with it", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const { app, probeCalls } = harness(undefined, { async detectClient() { await gate; return false; } });
    const starting = app.start();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(probeCalls, []);
    release();
    await starting;
    assert.deepEqual(probeCalls, ["uv", "git", "node", "pwsh", "vscode", "gh"]);
    await app.stop();
  });

  it("selects the tools that are not ready after a check and keeps the student's changes until the next check", async () => {
    const { app } = harness(undefined, {
      async probe(tool) {
        if (tool === "uv") return ready("uv 0.5.1");
        if (tool === "node") return { readiness: "needsRepair", reason: "需要 Node.js LTS，且 npm 必須可正常執行" };
        return { readiness: "missing" };
      },
    });
    await app.checkEnvironment();
    const selected = () => app.view().tools.filter((tool) => tool.selected).map((tool) => tool.id);
    assert.deepEqual(selected(), ["git", "node", "pwsh", "vscode", "gh"]);
    app.selectEnvironment(["node"]);
    assert.deepEqual(selected(), ["node"]);
    assert.deepEqual(selected(), ["node"]);
    await app.checkEnvironment();
    assert.deepEqual(selected(), ["git", "node", "pwsh", "vscode", "gh"]);
  });

  it("keeps a selection the student changed while the check was still running", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const { app } = harness(undefined, { async probe() { await gate; return { readiness: "missing" }; } });
    const checking = app.checkEnvironment();
    app.selectEnvironment(["git"]);
    release();
    await checking;
    assert.deepEqual(app.view().tools.filter((tool) => tool.selected).map((tool) => tool.id), ["git"]);
  });

  it("waits for a running check before installing so it installs against fresh readiness", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const events: string[] = [];
    const { app } = harness(undefined, {
      async probe(tool) { await gate; events.push(`probe ${tool}`); return { readiness: "missing" }; },
      async install(tool) { events.push(`install ${tool}`); return { exitCode: 0, output: "" }; },
    });
    const checking = app.checkEnvironment();
    app.selectEnvironment(["uv"]);
    const installing = app.confirmEnvironment();
    release();
    await Promise.all([checking, installing]);
    assert.deepEqual(events.slice(0, 7), ["probe uv", "probe git", "probe node", "probe pwsh", "probe vscode", "probe gh", "install uv"]);
  });

  it("keeps installing after a tool fails and lists every failed tool with its reason", async () => {
    const installed = new Set<EnvironmentToolId>();
    const { app, installCalls } = harness(undefined, {
      async probe(tool) {
        if (tool === "node") return { readiness: "needsRepair", version: "v25.0.0", reason: "需要 Node.js LTS，且 npm 必須可正常執行" };
        return installed.has(tool) ? ready(tool) : { readiness: "missing", reason: `找不到 ${tool}` };
      },
      async install(tool) {
        if (tool === "git") throw new Error("spawn failed");
        if (tool === "uv" || tool === "pwsh") installed.add(tool);
        return { exitCode: 0, output: "", exitAccepted: true };
      },
    });
    app.selectEnvironment(["uv", "git", "node", "pwsh"]);
    await app.confirmEnvironment();
    assert.deepEqual(installCalls, ["uv", "git", "node", "pwsh"]);
    const view = app.view();
    assert.deepEqual(view.tools.slice(0, 4).map((tool) => tool.readiness), ["ready", "missing", "needsRepair", "ready"]);
    assert.equal(
      view.environmentNotice,
      "git 安裝後仍偵測不到：找不到 git。請稍後按「重新檢查」。Node.js 安裝後仍需要修復：需要 Node.js LTS，且 npm 必須可正常執行。請稍後按「重新檢查」。",
    );
  });

  it("shows why an installer never ran, such as a failed download", async () => {
    const { app } = harness(undefined, {
      probe: async () => ({ readiness: "missing", reason: "找不到 code" }),
      install: async () => ({ exitCode: undefined, output: "", exitAccepted: false, failure: "下載失敗：連線逾時" }),
    });
    app.selectEnvironment(["vscode"]);
    await app.confirmEnvironment();
    assert.equal(app.view().environmentNotice, "VS Code 下載失敗：連線逾時，安裝後仍偵測不到：找不到 code。請稍後按「重新檢查」。");
  });

  it("selects only the tools still not ready after an install, so confirming again retries just those", async () => {
    let gitWorks = false;
    const { app, installCalls } = harness(undefined, {
      async probe(tool) { return tool === "git" && !gitWorks ? { readiness: "missing" } : ready(tool); },
    });
    app.selectEnvironment(["uv", "git"]);
    await app.confirmEnvironment();
    assert.deepEqual(app.view().tools.filter((tool) => tool.selected).map((tool) => tool.id), ["git"]);
    gitWorks = true;
    await app.confirmEnvironment();
    assert.deepEqual(installCalls, ["uv", "git", "git"]);
    assert.equal(app.view().environmentNotice, undefined);
  });

  it("verifies each tool right after installing it, before the next install starts", async () => {
    const events: string[] = [];
    const installed = new Set<EnvironmentToolId>();
    const { app } = harness(undefined, {
      async probe(tool) {
        events.push(`probe ${tool}`);
        return installed.has(tool) ? ready(tool) : { readiness: "missing" };
      },
      async install(tool) {
        events.push(`install ${tool}`);
        installed.add(tool);
        return { exitCode: 0, output: "", exitAccepted: true };
      },
    });
    await app.setProjectFolder("D:\\lesson");
    app.selectEnvironment(["uv", "git"]);
    await app.confirmEnvironment();
    assert.deepEqual(events, ["install uv", "probe uv", "install git", "probe git"]);
    const view = app.view();
    assert.equal(view.tools.find((tool) => tool.id === "uv")?.readiness, "ready");
    assert.equal(view.tools.find((tool) => tool.id === "git")?.readiness, "ready");
    assert.equal(view.environmentNotice, undefined);
  });

  it("fails an install that exits 0 when verification does not pass", async () => {
    const { app } = harness(undefined, {
      async probe(tool) {
        return tool === "node" ? { readiness: "needsRepair", version: "v25.0.0", reason: "需要 Node.js LTS，且 npm 必須可正常執行" } : ready(tool);
      },
      install: async () => ({ exitCode: 0, output: "", exitAccepted: true }),
    });
    app.selectEnvironment(["node", "pwsh"]);
    await app.confirmEnvironment();
    const view = app.view();
    assert.equal(view.tools.find((tool) => tool.id === "node")?.readiness, "needsRepair");
    assert.equal(view.environmentNotice, "Node.js 安裝後仍需要修復：需要 Node.js LTS，且 npm 必須可正常執行。請稍後按「重新檢查」。");
  });

  it("names a rejected installer exit code when the tool is still not detected", async () => {
    const { app } = harness(undefined, {
      install: async () => ({ exitCode: 1, output: "boom", exitAccepted: false }),
    });
    await app.setProjectFolder("D:\\lesson");
    app.selectEnvironment(["git"]);
    await app.confirmEnvironment();
    const view = app.view();
    assert.equal(view.tools.find((tool) => tool.id === "git")?.readiness, "missing");
    assert.equal(view.environmentNotice, "git 安裝失敗（結束碼 1），安裝後仍偵測不到：找不到 git。請稍後按「重新檢查」。");
  });

  it("counts an install as successful when verification passes, whatever the installer exit code", async () => {
    let installed = false;
    const { app } = harness(undefined, {
      async probe(tool) { return tool === "git" && installed ? ready("git version 2.47.0") : { readiness: "missing" }; },
      async install() { installed = true; return { exitCode: 1, output: "No available upgrade found.\n", exitAccepted: false }; },
    });
    await app.setProjectFolder("D:\\lesson");
    app.selectEnvironment(["git"]);
    await app.confirmEnvironment();
    const view = app.view();
    assert.equal(view.tools.find((tool) => tool.id === "git")?.readiness, "ready");
    assert.equal(view.environmentNotice, undefined);
  });

  it("is ready with a restart suggestion when the installer asks for a reboot and verification passes", async () => {
    const { app } = harness(undefined, {
      probe: async (tool) => tool === "pwsh" ? ready("PowerShell 7.4.6") : { readiness: "missing" },
      install: async () => ({ exitCode: 3010, output: "", exitAccepted: true, rebootRequired: true }),
    });
    await app.setProjectFolder("D:\\lesson");
    app.selectEnvironment(["pwsh"]);
    await app.confirmEnvironment();
    const view = app.view();
    assert.equal(view.tools.find((tool) => tool.id === "pwsh")?.readiness, "ready");
    assert.equal(view.environmentNotice, "PowerShell 7 已就緒，建議重新開機。");
  });

  it("needs repair and asks to restart, then recheck, when the installer asks for a reboot and verification fails", async () => {
    const { app } = harness(undefined, {
      probe: async (tool) => tool === "pwsh" ? { readiness: "needsRepair", reason: "pwsh --version 失敗（結束碼 1）" } : { readiness: "missing" },
      install: async () => ({ exitCode: 3010, output: "", exitAccepted: true, rebootRequired: true }),
    });
    await app.setProjectFolder("D:\\lesson");
    app.selectEnvironment(["pwsh"]);
    await app.confirmEnvironment();
    const view = app.view();
    assert.equal(view.tools.find((tool) => tool.id === "pwsh")?.readiness, "needsRepair");
    assert.equal(view.environmentNotice, "PowerShell 7 安裝後仍需要修復：pwsh --version 失敗（結束碼 1）。請重新開機後按「重新檢查」。");
  });

  it("needs repair, not missing, when the installer asks for a reboot and the tool is not detected yet", async () => {
    const { app } = harness(undefined, {
      probe: async () => ({ readiness: "missing", reason: "找不到 pwsh" }),
      install: async () => ({ exitCode: 3010, output: "", exitAccepted: true, rebootRequired: true }),
    });
    app.selectEnvironment(["pwsh"]);
    await app.confirmEnvironment();
    const pwsh = app.view().tools.find((tool) => tool.id === "pwsh");
    assert.equal(pwsh?.readiness, "needsRepair");
    assert.equal(pwsh?.selected, true);
    assert.equal(app.view().environmentNotice, "PowerShell 7 安裝後仍需要修復：找不到 pwsh。請重新開機後按「重新檢查」。");
  });

  it("uses the verification the installer already ran instead of probing the tool again", async () => {
    const { app, probeCalls } = harness(undefined, {
      install: async () => ({ exitCode: 0, output: "", exitAccepted: true, verified: { readiness: "ready", version: "1.105.1" } }),
    });
    app.selectEnvironment(["vscode"]);
    await app.confirmEnvironment();
    assert.deepEqual(probeCalls, []);
    assert.equal(app.view().tools.find((tool) => tool.id === "vscode")?.readiness, "ready");
    assert.equal(app.view().environmentNotice, undefined);
  });

  it("verifies a tool whose installer throws instead of trusting it", async () => {
    const { app, probeCalls } = harness(undefined, {
      async install() { throw new Error("spawn failed"); },
    });
    app.selectEnvironment(["uv"]);
    await app.confirmEnvironment();
    assert.deepEqual(probeCalls, ["uv"]);
    assert.match(app.view().environmentNotice ?? "", /^uv 安裝後仍偵測不到/);
  });

  it("does not install when the selection is empty", async () => {
    const { app, installCalls } = harness();
    await app.setProjectFolder("D:\\lesson");
    app.selectEnvironment([]);
    await app.confirmEnvironment();
    assert.deepEqual(installCalls, []);
  });


  it("shows each tool's stage and download bytes while an Environment Install runs", async () => {
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    const installs: Partial<Record<EnvironmentToolId, { report: (progress: EnvironmentInstallReport) => void; finish: (result: EnvironmentInstallResult) => void }>> = {};
    let verifyUv: (readiness: ToolReadiness) => void = () => {};
    let installing = false;
    const { app } = harness(undefined, {
      probe: async (tool) => {
        if (installing && tool === "uv") return new Promise<ToolReadiness>((resolve) => { verifyUv = resolve; });
        return { readiness: "missing" };
      },
      install: (tool, _signal, onProgress) => new Promise((resolve) => {
        installs[tool] = { report: (progress) => onProgress?.(progress), finish: resolve };
      }),
    });
    await app.checkEnvironment();
    installing = true;
    app.selectEnvironment(["uv", "git"]);
    const run = app.confirmEnvironment();
    const stage = (id: EnvironmentToolId) => app.view().tools.find((tool) => tool.id === id)?.progress;
    assert.equal(app.view().environmentInstalling, true);
    assert.deepEqual(stage("uv"), { stage: "waiting" });
    assert.deepEqual(stage("git"), { stage: "waiting" });
    assert.equal(stage("node"), undefined);
    await settle();
    assert.deepEqual(stage("uv"), { stage: "preparing" });
    installs.uv!.report({ stage: "downloading", downloaded: 1_048_576 });
    assert.deepEqual(stage("uv"), { stage: "downloading", downloaded: 1_048_576 });
    installs.uv!.report({ stage: "downloading", downloaded: 2_097_152, total: 8_388_608 });
    assert.deepEqual(stage("uv"), { stage: "downloading", downloaded: 2_097_152, total: 8_388_608 });
    installs.uv!.report({ stage: "installing" });
    assert.deepEqual(stage("uv"), { stage: "installing" });
    installs.uv!.finish({ exitCode: 0, output: "" });
    await settle();
    assert.deepEqual(stage("uv"), { stage: "verifying" });
    verifyUv({ readiness: "ready", version: "uv 0.5.1" });
    await settle();
    assert.deepEqual(stage("uv"), { stage: "done" });
    // 下一個工具開始時是「準備中」；安裝程式啟動後由 environment 回報「安裝中」。
    assert.deepEqual(stage("git"), { stage: "preparing" });
    installs.git!.finish({ exitCode: 1, output: "" });
    await settle();
    await settle();
    await run;
    const view = app.view();
    assert.equal(view.environmentInstalling, false);
    assert.equal(view.commandRunning, false);
    assert.equal(view.tools.find((tool) => tool.id === "uv")?.readiness, "ready");
    assert.equal(view.tools.every((tool) => tool.progress === undefined), true);
  });

  it("shows a separate winget row that follows the preparation and is absent from the result", async () => {
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    let prepare: (progress: EnvironmentPreparationReport) => void = () => {};
    let finishGit: (result: EnvironmentInstallResult) => void = () => {};
    const { app } = harness(undefined, {
      probe: async () => ({ readiness: "missing" }),
      install: (_tool, _signal, _onProgress, onPreparation) => new Promise((resolve) => { prepare = onPreparation!; finishGit = resolve; }),
    });
    await app.checkEnvironment();
    app.selectEnvironment(["git"]);
    const run = app.confirmEnvironment();
    await settle();
    assert.equal(app.view().winget, undefined);
    prepare({ stage: "downloading", downloaded: 1, total: 4, partIndex: 1, partCount: 2 });
    assert.deepEqual(app.view().winget, { stage: "downloading", downloaded: 1, total: 4, partIndex: 1, partCount: 2 });
    prepare({ stage: "installing" });
    assert.deepEqual(app.view().winget, { stage: "installing" });
    prepare({ stage: "done" });
    assert.deepEqual(app.view().winget, { stage: "done" });
    // The row is not a tool: it cannot be selected and does not touch the tool's own stage.
    assert.equal(app.view().tools.some((tool) => (tool.id as string) === "winget"), false);
    assert.deepEqual(app.view().tools.find((tool) => tool.id === "git")?.progress, { stage: "preparing" });
    finishGit({ exitCode: 0, output: "" });
    await settle(); await settle();
    await run;
    assert.equal(app.view().winget, undefined);
  });

  it("shows the winget failure reason on the row without failing the tool", async () => {
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    let finishGit: (result: EnvironmentInstallResult) => void = () => {};
    const { app } = harness(undefined, {
      probe: async () => ({ readiness: "missing" }),
      install: (_tool, _signal, _onProgress, onPreparation) => new Promise((resolve) => {
        onPreparation?.({ stage: "failed", reason: "下載失敗" });
        finishGit = resolve;
      }),
    });
    await app.checkEnvironment();
    app.selectEnvironment(["git"]);
    const run = app.confirmEnvironment();
    await settle();
    assert.deepEqual(app.view().winget, { stage: "failed", reason: "下載失敗" });
    assert.deepEqual(app.view().tools.find((tool) => tool.id === "git")?.progress, { stage: "preparing" });
    finishGit({ exitCode: 0, output: "" });
    await settle(); await settle();
    await run;
    assert.equal(app.view().winget, undefined);
    assert.equal(app.view().environmentNotice?.includes("下載失敗") ?? false, false);
  });

  it("reports a failed tool's stage while later tools keep installing", async () => {
    let finishNode: (result: EnvironmentInstallResult) => void = () => {};
    const { app } = harness(undefined, {
      install: async (tool) => tool === "node"
        ? new Promise<EnvironmentInstallResult>((resolve) => { finishNode = resolve; })
        : { exitCode: 1, output: "" },
    });
    await app.checkEnvironment();
    app.selectEnvironment(["git", "node"]);
    const run = app.confirmEnvironment();
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
    const stage = (id: EnvironmentToolId) => app.view().tools.find((tool) => tool.id === id)?.progress;
    assert.deepEqual(stage("git"), { stage: "failed" });
    // 還沒回報下載或安裝之前不假裝已經在安裝。
    assert.deepEqual(stage("node"), { stage: "preparing" });
    finishNode({ exitCode: 0, output: "" });
    await run;
  });

  it("holds the command lock while an install is pending", async () => {
    let release: (value: { exitCode: number | undefined; output: string }) => void =
      () => {};
    const gate = new Promise<{ exitCode: number | undefined; output: string }>(
      (resolve) => {
        release = resolve;
      },
    );
    const { app, runCalls, fileReads } = harness(undefined, {
      files: {
        "D:\\other": `
actions:
  - id: other
    title: Other
    kind: skill
    command: echo other
`,
      },
      install: async () => gate,
    });
    await app.setProjectFolder("D:\\lesson");
    await connect(app, "Ada");
    app.selectEnvironment(["uv"]);
    const pending = app.confirmEnvironment();
    assert.equal(app.view().commandRunning, true);
    app.prepare("demo");
    await app.confirm();
    assert.equal(runCalls.length, 0);
    await app.setProjectFolder("D:\\other");
    assert.equal(app.view().projectFolder, "D:\\lesson");
    assert.deepEqual(fileReads, []);
    release({ exitCode: 0, output: "" });
    await pending;
    assert.equal(app.view().commandRunning, false);
    assert.equal(app.view().projectFolder, "D:\\lesson");
    assert.equal(JSON.stringify(app.view()).includes(KEY), false);
  });

  it("does not start an install while a lesson command is running", async () => {
    let release: (value: string) => void = () => {};
    const gate = new Promise<string>((resolve) => {
      release = resolve;
    });
    const { app, installCalls, runCalls } = harness(undefined, {
      run: async () => gate,
    });
    await app.setProjectFolder("D:\\lesson");
    await connect(app, "Ada");
    app.prepare("demo");
    const running = app.confirm();
    assert.equal(runCalls.length, 1);
    app.selectEnvironment(["uv", "git"]);
    await app.confirmEnvironment();
    assert.deepEqual(installCalls, []);
    assert.equal(app.view().projectFolder, "D:\\lesson");
    release("done\n");
    await running;
    assert.equal(JSON.stringify(app.view()).includes(KEY), false);
  });
});

describe("close window", () => {
  it("refuses to stop during an installation and preserves the classroom connection", async () => {
    let release!: (result: { exitCode: number; output: string }) => void;
    const gate = new Promise<{ exitCode: number; output: string }>(resolve => { release = resolve; });
    const { app, proxyStops, storedKey } = harness(undefined, { install: async () => gate });
    await app.start();
    await connect(app, "Ada");
    await app.setProjectFolder("D:\\lesson");
    app.selectEnvironment(["uv"]);
    const installing = app.confirmEnvironment();
    try {
      await assert.rejects(app.stop(), /安裝中/);
      assert.equal(proxyStops(), 0);
      assert.equal(await storedKey(), KEY);
    } finally { release({ exitCode: 0, output: "" }); await installing; }
    await app.stop();
    assert.equal(await storedKey(), KEY);
  });
  it("does not stop the process", async () => {
    const { app, stops, storedKey, clipboardWrites } = harness();
    await connect(app, "Ada");
    app.closeWindow();
    assert.equal(stops(), 0);
    assert.equal(app.view().connected, true);
    assert.equal(app.view().classLabel, "Demo · Week 1");
    assert.equal(app.view().canCopyKey, true);
    assert.equal(await storedKey(), KEY);
    await app.copyKey();
    assert.equal(clipboardWrites(), 1);
    assert.equal(stops(), 0);
  });

  it("does not stop the proxy or change routes", async () => {
    const { app, docs, proxyStops, routeWrites } = harness(undefined, {
      codex: { trust: "always", mcp: { server: "local" } },
      claudeTerminal: { theme: "dark", ANTHROPIC_API_KEY: "sk-ant-keep" },
    });
    await app.start();
    const writes = { ...routeWrites };
    app.closeWindow();
    assert.equal(proxyStops(), 0);
    assert.deepEqual(routeWrites, writes);
    assert.equal(docs.codex.openai_base_url, undefined);
    assert.equal(docs.codex.trust, "always");
    assert.deepEqual(docs.codex.mcp, { server: "local" });
    assert.equal(docs.claudeTerminal.ANTHROPIC_BASE_URL, undefined);
    assert.equal(docs.claudeTerminal.ANTHROPIC_API_KEY, "sk-ant-keep");
    assert.equal(app.view().connected, false);
    assert.equal(JSON.stringify(app.view()).includes(KEY), false);
  });
});

describe.skip("retired shared VCRouter startup provider", () => {
  it("appends one VCRouter addressed at the local proxy and leaves other providers unchanged", async () => {
    const openRouter = {
      name: "OpenRouter",
      vendor: "openrouter",
      apiKey: "keep-me",
      models: [{ id: "keep-or", name: "keep-or" }],
    };
    const { app, copilotWrites, storedKey } = harness(undefined, {
      providers: [openRouter],
    });
    await connect(app, "Ada");
    assert.equal(await storedKey(), KEY);
    await app.start();
    assert.equal(copilotWrites().length, 1);
    const written = copilotWrites()[0];
    assert.deepEqual(written?.providers[0], openRouter);
    assert.deepEqual(written?.providers[1], {
      name: "VCRouter",
      url: "http://127.0.0.1:47821",
    });
    assert.equal(written?.providers.length, 2);
    assert.equal(Object.hasOwn(written?.providers[1] ?? {}, "apiKey"), false);
    assert.equal(JSON.stringify(written).includes(KEY), false);
    assert.equal(JSON.stringify(app.view()).includes(KEY), false);
  });

  it("asks for a full VS Code restart only when VCRouter is inserted", async () => {
    const { app } = harness(undefined, {
      providers: [{ name: "OpenRouter", apiKey: "keep-me" }],
    });
    await connect(app, "Ada");
    await app.start();
    assert.deepEqual(app.view().mustRestart, ["codex", "claude", "vscode"]);
    assert.equal(JSON.stringify(app.view()).includes(KEY), false);
  });

  it("does not write when VCRouter is already present", async () => {
    const existing = [
      { name: "OpenRouter", apiKey: "keep-me" },
      {
        name: "VCRouter",
        url: "http://127.0.0.1:9",
        models: [{ id: "leave-me" }],
      },
    ];
    const { app, copilotWrites } = harness(undefined, { providers: existing });
    await connect(app, "Ada");
    await app.start();
    await app.setSwitch("classroom");
    await app.setSwitch("native");
    assert.equal(copilotWrites().length, 0);
    assert.deepEqual(app.view().mustRestart, ["codex", "claude"]);
    assert.equal(JSON.stringify(app.view()).includes(KEY), false);
  });

  it("does not add or remove providers when the switch changes after the first insert", async () => {
    const { app, copilotWrites, copilotProviders } = harness(undefined, {
      providers: [{ name: "OpenRouter", apiKey: "keep-me" }],
    });
    await connect(app, "Ada");
    await app.start();
    const afterInsert = copilotProviders();
    await app.setSwitch("classroom");
    await app.setSwitch("native");
    assert.deepEqual(copilotProviders(), afterInsert);
    assert.equal(copilotWrites().length, 1);
    assert.equal(
      afterInsert.filter((provider) => provider.name === "VCRouter").length,
      1,
    );
    assert.equal(
      afterInsert.some((provider) => provider.name === "OpenRouter"),
      true,
    );
  });

  it("refuses VCRouter while the proxy is stopped and never sends Native into it", async () => {
    const { app, proxyReceived } = harness();
    await connect(app, "Ada");
    await app.start();
    await app.copilotRequest("native");
    assert.deepEqual(proxyReceived(), []);
    await app.stop();
    await assert.rejects(() => app.copilotRequest("VCRouter"), (err: unknown) => {
      assert.equal(String(err).includes(KEY), false);
      return true;
    });
    assert.deepEqual(proxyReceived(), []);
    await app.copilotRequest("native");
    assert.deepEqual(proxyReceived(), []);
  });

  it("accepts VCRouter after start again and still skips Native", async () => {
    const { app, proxyReceived, copilotProviders } = harness();
    await app.start();
    await app.stop();
    assert.equal(
      copilotProviders().some((provider) => provider.name === "VCRouter"),
      true,
    );
    await app.start();
    await app.copilotRequest("native");
    assert.deepEqual(proxyReceived(), []);
    await app.copilotRequest("VCRouter");
    assert.deepEqual(proxyReceived(), ["VCRouter"]);
  });

  it("forwards allowed classroom Codex and Claude models to the router with the key", async () => {
    const { app, sent } = harness();
    await connect(app, "Ada");
    await app.start();
    await app.setSwitch("classroom");
    const codex = await app.forward({ client: "codex", model: "second-looking-but-first" });
    const claude = await app.forward({
      client: "claude",
      model: "later",
    });
    assert.deepEqual(codex, {
      client: "codex",
      target: "router",
      model: "second-looking-but-first",
    });
    assert.deepEqual(claude, {
      client: "claude",
      target: "router",
      model: "later",
    });
    assert.equal(sent()[0]?.target, "router");
    assert.equal(sent()[0]?.apiKey, KEY);
    assert.equal(sent()[1]?.target, "router");
    assert.equal(sent()[1]?.model, "later");
    assert.equal(sent()[1]?.apiKey, KEY);
    assert.equal(JSON.stringify(codex).includes(KEY), false);
    assert.equal(JSON.stringify(claude).includes(KEY), false);
    assert.equal(JSON.stringify(app.view()).includes(KEY), false);
  });

  it("forwards native Codex to ChatGPT and native Claude to claude.ai without the key", async () => {
    const { app, sent } = harness(undefined, {
      codex: { openai_base_url: "https://old.example/v1" },
      claudeTerminal: { ANTHROPIC_BASE_URL: "https://third.example" },
    });
    await connect(app, "Ada");
    await app.start();
    await app.setSwitch("native");
    const codex = await app.forward({ client: "codex", model: "gpt-4.1" });
    const claude = await app.forward({ client: "claude", model: "claude-sonnet" });
    assert.deepEqual(codex, {
      client: "codex",
      target: "chatgpt",
      model: "gpt-4.1",
    });
    assert.deepEqual(claude, {
      client: "claude",
      target: "claude.ai",
      model: "claude-sonnet",
    });
    assert.equal(sent()[0]?.target, "chatgpt");
    assert.equal(sent()[0]?.model, "gpt-4.1");
    assert.equal("apiKey" in (sent()[0] ?? {}), false);
    assert.equal(sent()[1]?.target, "claude.ai");
    assert.equal("apiKey" in (sent()[1] ?? {}), false);
    const sentText = JSON.stringify(sent());
    assert.equal(sentText.includes(KEY), false);
    assert.equal(sentText.includes("old.example"), false);
    assert.equal(sentText.includes("third.example"), false);
    assert.equal(JSON.stringify(app.view()).includes(KEY), false);
  });

  it("forwards VCRouter to the classroom upstream even when the switch is native", async () => {
    const { app, sent, proxyReceived } = harness();
    await connect(app, "Ada");
    await app.start();
    await app.setSwitch("native");
    await app.copilotRequest("native");
    assert.deepEqual(proxyReceived(), []);
    assert.deepEqual(sent(), []);
    await app.copilotRequest("VCRouter");
    assert.deepEqual(proxyReceived(), ["VCRouter"]);
    assert.equal(sent()[0]?.client, "copilot");
    assert.equal(sent()[0]?.target, "router");
    assert.equal(sent()[0]?.model, "second-looking-but-first");
    assert.equal(sent()[0]?.apiKey, KEY);
    assert.equal(JSON.stringify(app.view()).includes(KEY), false);
  });

  it("does not forward after the proxy stops", async () => {
    const { app, sent } = harness();
    await connect(app, "Ada");
    await app.start();
    await app.setSwitch("classroom");
    await app.stop();
    await assert.rejects(() => app.copilotRequest("VCRouter"), (err: unknown) => {
      assert.equal(String(err).includes(KEY), false);
      return true;
    });
    await assert.rejects(
      () => app.forward({ client: "codex", model: "gpt-4.1" }),
      (err: unknown) => {
        assert.equal(String(err).includes(KEY), false);
        return true;
      },
    );
    assert.deepEqual(sent(), []);
    assert.equal(JSON.stringify(app.view()).includes(KEY), false);
  });

  it("does not stop the proxy when the window closes", async () => {
    const { app, stops, proxyReceived } = harness();
    await connect(app, "Ada");
    await app.start();
    app.closeWindow();
    assert.equal(stops(), 0);
    await app.copilotRequest("VCRouter");
    assert.deepEqual(proxyReceived(), ["VCRouter"]);
    assert.equal(JSON.stringify(app.view()).includes(KEY), false);
  });
});

it("redeem stores connection identity without writing the retired combined route state", async () => {
 const h = harness();
 await connect(h.app, "Student");
 assert.deepEqual(await h.storedConnection(), {
  version: 2, apiKey: KEY, displayName: "Student", className: "Demo", sessionName: "Week 1", classSessionId: 99, loginMethod: "nickname",
 });
});

it("does not expose the connection key in installation output", async () => {
  const h = harness(undefined, { run: async () => `failed credential: ${KEY}` });
  await connect(h.app, "Student");
  await h.app.setProjectFolder("C:/project");
  h.app.prepare("demo");
  await h.app.confirm();
  assert.equal(JSON.stringify(h.app.view()).includes(KEY), false);
  assert.equal(renderPage(h.app.view()).includes(KEY), false);
});

it("startup restores saved Classroom mode once after fetching a fresh nonempty allowlist", async () => {
  const storage = createConnectionStorage(createMemorySecureStorage());
  await storage.setConnection({ version: 2, apiKey: KEY, displayName: "Student", className: "Saved", sessionName: "Lesson", loginMethod: "nickname", mode: "classroom" });
  const h = harness(undefined, { storage });
  await Promise.all([h.app.start(), h.app.start()]);
  assert.equal(h.app.view().connected, true);
  assert.equal(h.app.view().classLabel, "Saved · Lesson");
  assert.equal(h.app.view().displayName, "Student");
  assert.equal(h.app.view().mode, "classroom");
  assert.deepEqual(h.modelOptions()?.ids, ["second-looking-but-first", "later"]);
  await h.app.forward({ client: "codex", model: "second-looking-but-first" });
  assert.equal(h.sent().at(-1)?.target, "router");
  assert.deepEqual(h.modelKeys, [KEY]);
  assert.deepEqual(h.catalogKeys, [KEY]);
  assert.equal(JSON.stringify(h.app.view()).includes(KEY), false);
});

it("a failed strict mode save preserves current routing and the mode restored next startup", async () => {
  const retained = createConnectionStorage(createMemorySecureStorage());
  await retained.setConnection({ version: 2, apiKey: KEY, className: "Saved", sessionName: "Lesson", mode: "native" });
  let fail = true;
  const storage: ConnectionStorage = {
    getConnection: () => retained.getConnection(),
    clearConnection: () => retained.clearConnection(),
    async setConnection(connection, options) {
      if (fail && options?.allowTemporary === false) throw new Error(`storage failure ${KEY}`);
      return retained.setConnection(connection);
    },
  };
  const h = harness(undefined, { storage });
  await h.app.start();
  await h.app.setSwitch("classroom");
  assert.equal(h.app.view().mode, "native");
  assert.equal(h.modelOptions(), null);
  assert.match(h.app.view().notice ?? "", /模式/);
  assert.equal(renderPage(h.app.view()).includes(KEY), false);
  await h.app.forward({ client: "codex", model: "second-looking-but-first" });
  assert.equal(h.sent().at(-1)?.target, "chatgpt");
  const restart = harness(undefined, { storage });
  await restart.app.start();
  assert.equal(restart.app.view().mode, "native");
  fail = false;
  await h.app.setSwitch("classroom");
  assert.equal(h.app.view().mode, "classroom");
  fail = true;
  await h.app.setSwitch("native");
  assert.equal(h.app.view().mode, "classroom");
  await h.app.forward({ client: "claude", model: "later" });
  assert.equal(h.sent().at(-1)?.target, "router");
  const secondRestart = harness(undefined, { storage });
  await secondRestart.app.start();
  assert.equal(secondRestart.app.view().mode, "classroom");
  fail = false;
  await h.app.setSwitch("native");
  const nativeRestart = harness(undefined, { storage });
  await nativeRestart.app.start();
  assert.equal(nativeRestart.app.view().mode, "native");
  assert.equal(nativeRestart.modelOptions(), null);
});

describe("saved Mode startup availability", () => {
  for (const mode of ["native", "classroom"] as const) {
    it(`preserves saved ${mode} across restart when a fresh allowlist is valid`, async () => {
      const storage = createConnectionStorage(createMemorySecureStorage());
      await storage.setConnection({ version: 2, apiKey: KEY, className: "Saved", mode });
      const h = harness(undefined, { storage });
      await h.app.start();
      assert.equal(h.app.view().mode, mode);
      assert.equal(h.modelOptions()?.ids.length ?? 0, mode === "classroom" ? 2 : 0);
      await h.app.forward({ client: "codex", model: "later" });
      assert.equal(h.sent().at(-1)?.target, mode === "classroom" ? "router" : "chatgpt");
    });
  }
  for (const unavailable of ["offline", "missing", "empty", "malformed"] as const) {
    it(`keeps saved Classroom identity and preference but uses Native on ${unavailable} startup`, async () => {
      const storage = createConnectionStorage(createMemorySecureStorage());
      await storage.setConnection({ version: 2, apiKey: KEY, displayName: "Student", className: "Saved", loginMethod: "nickname", mode: "classroom" });
      let recovered = false;
      const h = harness(undefined, { storage, async sessionModels() {
        if (recovered) return ["freshly-allowed"];
        if (unavailable === "offline") throw new Error(`offline ${KEY}`);
        if (unavailable === "missing") return JSON.parse("{}");
        if (unavailable === "malformed") return JSON.parse('[null]');
        return [];
      } });
      await h.app.start();
      assert.equal(h.app.view().connected, true);
      assert.equal(h.app.view().classLabel, "Saved");
      assert.equal(h.app.view().displayName, "Student");
      assert.equal(h.app.view().mode, "native");
      assert.equal(h.app.view().modelId, undefined);
      assert.equal(h.modelOptions(), null);
      assert.equal(renderPage(h.app.view()).includes(KEY), false);
      await h.app.forward({ client: "codex", model: "freshly-allowed" });
      assert.equal(h.sent().at(-1)?.target, "chatgpt");
      assert.equal((await storage.getConnection())?.mode, "classroom");
      await assert.rejects(h.app.forward({ client: "copilot", model: "freshly-allowed" }), /沒有上課模型/);
      recovered = true;
      await h.app.reloadAllowlist();
      await h.app.setSwitch("classroom");
      assert.equal(h.app.view().mode, "classroom");
      assert.deepEqual(h.modelOptions()?.ids, ["freshly-allowed"]);
      await h.app.forward({ client: "claude", model: "freshly-allowed" });
      assert.equal(h.sent().at(-1)?.target, "router");
    });
  }
});

it("a malformed Reload response preserves prior Classroom models as last-known-good", async () => {
  const storage = createConnectionStorage(createMemorySecureStorage());
  await storage.setConnection({ version: 2, apiKey: KEY, className: "Saved", mode: "classroom" });
  let missing = false;
  const h = harness(undefined, { storage, async sessionModels() { return missing ? JSON.parse("null") : ["allowed"]; } });
  await h.app.start();
  assert.equal(h.app.view().mode, "classroom");
  missing = true;
  await h.app.reloadAllowlist();
  assert.equal(h.app.view().mode, "classroom");
  assert.equal(h.app.view().modelId, "allowed");
  assert.match(h.app.view().notice ?? "", /重新載入.*失敗|保留.*模型/);
  await h.app.forward({ client: "claude", model: "allowed" });
  assert.equal(h.sent().at(-1)?.target, "router");
  assert.equal((await storage.getConnection())?.mode, "classroom");
  missing = false;
  await h.app.reloadAllowlist();
  assert.equal(h.app.view().notice, undefined);
  await h.app.forward({ client: "claude", model: "allowed" });
  assert.equal(h.sent().at(-1)?.target, "router");
});

it("Reload preserves the last-known-good catalogs on refresh failure and reports the error", async () => {
  let offline = false;
  const h = harness(undefined, {
    async sessionModels() {
      if (offline) throw new Error("router unavailable");
      return ["allowed", "other"];
    },
  });
  await h.app.start();
  await connect(h.app, "Student");
  await h.app.setSwitch("classroom");
  offline = true;

  await h.app.reloadAllowlist();

  assert.deepEqual(h.app.view().allowedModels, ["allowed", "other"]);
  assert.equal(h.app.view().mode, "classroom");
  assert.match(h.app.view().notice ?? "", /重新載入.*失敗|保留.*模型/);
  assert.equal((await h.app.forward({ client: "codex", model: "other" })).model, "other");
});

it("rejects a removed model on every route while an already-started request finishes its snapshot", async () => {
  let ids = ["old", "kept"];
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const sending = new Promise<void>(resolve => { entered = resolve; });
  const h = harness(undefined, {
    sessionModels: async () => ids,
    send: async upstream => {
      if (upstream.model === "old") {
        entered();
        await gate;
      }
    },
  });
  await h.app.start();
  await connect(h.app, "Student");
  await h.app.setSwitch("classroom");
  const inFlight = h.app.forward({ client: "codex", model: "old" });
  await sending;
  ids = ["kept"];

  await h.app.reloadAllowlist();

  for (const client of ["codex", "claude", "copilot"] as const) {
    await assert.rejects(h.app.forward({ client, model: "old" }), /old.*不在課堂允許清單/);
  }
  await assert.rejects(h.app.forward({ client: "codex", model: "" }), /missing.*不在課堂允許清單/);
  release();
  assert.equal((await inFlight).model, "old");
});


it("malformed Router metadata preserves the current persistent connection before any save", async () => {
  const original = { version: 2 as const, apiKey: "old-key", displayName: "Old student", className: "Old", loginMethod: "nickname" as const, mode: "classroom" as const };
  let saves = 0;
  const h = harness(JSON.parse('{"class_name":42}'), { storage: {
    async getConnection() { return structuredClone(original); },
    async setConnection() { saves++; return { persistence: "persistent" }; },
    async clearConnection() { throw new Error("must retain original"); },
  } });
  await h.app.start();
  const before = h.app.view();
  await connect(h.app, "New student");
  assert.equal(saves, 0);
  assert.equal(h.app.view().classLabel, before.classLabel);
  assert.equal(h.app.view().displayName, "Old student");
  assert.equal(h.app.view().mode, "classroom");
  assert.match(h.app.view().notice ?? "", /資料格式/);
  await h.app.copyKey(); assert.equal(h.clipboard(), "old-key");
  await h.app.forward({ client: "copilot", model: "later" });
  assert.equal(h.sent()[0]?.apiKey, "old-key");
});


it("failed Classroom model publication restores Native routes and persists the safe mode", async () => {
  const disk = persistentStorageFake();
  let fail = false, restorations = 0;
  const h = harness(undefined, { storage: disk, async setModelOptions(value) {
    if (fail && value) throw new Error(KEY);
    if (fail && !value) restorations++;
  } });
  await h.app.start();
  await connect(h.app, "Student");
  fail = true;
  await assert.doesNotReject(h.app.setSwitch("classroom"));
  assert.equal(h.app.view().mode, "native");
  assert.equal((await disk.getConnection())?.mode, "native");
  assert.equal(restorations, 1);
  assert.match(h.app.view().notice ?? "", /模型設定/);
  assert.doesNotMatch(renderPage(h.app.view()), /vcr_sk_nick/);
  await h.app.forward({ client: "codex", model: "later" });
  assert.equal(h.sent()[0]?.target, "chatgpt");
});


it("failed route and mode compensation reports partial failure while routing Native", async () => {
  const disk = persistentStorageFake();
  let failing = false;
  const h = harness(undefined, { storage: {
    getConnection: () => disk.getConnection(), clearConnection: () => disk.clearConnection(),
    async setConnection(value) {
      if (failing && value.mode === "native") throw new Error(KEY);
      return disk.setConnection(value);
    },
  }, async setModelOptions() { if (failing) throw new Error(KEY); } });
  await h.app.start(); await connect(h.app, "Student");
  failing = true;
  await assert.doesNotReject(h.app.setSwitch("classroom"));
  assert.equal(h.app.view().mode, "native");
  assert.equal((await disk.getConnection())?.mode, "classroom");
  assert.match(h.app.view().notice ?? "", /部分客戶端設定無法恢復/);
  assert.match(h.app.view().notice ?? "", /重新啟動仍可能恢復 Classroom/);
  assert.doesNotMatch(renderPage(h.app.view()), /vcr_sk_nick/);
  await h.app.forward({ client: "codex", model: "later" }); assert.equal(h.sent()[0]?.target, "chatgpt");
});

it("Native route restoration failure is controlled and retains the safely committed Native mode", async () => {
  const disk = persistentStorageFake(); let failing = false;
  const h = harness(undefined, { storage: disk, async setModelOptions(value) { if (failing && !value) throw new Error(KEY); } });
  await h.app.start(); await connect(h.app, "Student"); await h.app.setSwitch("classroom");
  failing = true;
  await assert.doesNotReject(h.app.setSwitch("native"));
  assert.equal(h.app.view().mode, "native"); assert.equal((await disk.getConnection())?.mode, "native");
  assert.match(h.app.view().notice ?? "", /部分客戶端設定無法恢復/);
  assert.doesNotMatch(h.app.view().notice ?? "", /vcr_sk_nick|重新啟動仍可能恢復 Classroom/);
  await h.app.forward({ client: "codex", model: "later" }); assert.equal(h.sent()[0]?.target, "chatgpt");
});

it("Native startup leaves personal Claude CLI and VS Code routes untouched", async () => {
  const h = harness(undefined, { claudeTerminal: { ANTHROPIC_BASE_URL: "https://personal.example", theme: "dark" }, vsCode: { "claudeCode.environmentVariables": [{ name: "ANTHROPIC_BASE_URL", value: "https://personal.example" }, { name: "OTHER", value: "keep" }] } });
  const original = structuredClone(h.docs);
  await h.app.start();
  assert.deepEqual(h.docs.claudeTerminal, original.claudeTerminal);
  assert.deepEqual(h.docs.vsCode["claudeCode.environmentVariables"], original.vsCode["claudeCode.environmentVariables"]);
});

it("Native startup recovery failure is visible and can be retried without restarting the app", async () => {
  let fail = true;
  const h = harness(undefined, { async setModelOptions(options) { if (fail && !options) throw new Error("synthetic restore failure"); } });
  await assert.doesNotReject(h.app.start());
  assert.equal(h.app.view().mode, "native");
  assert.match(h.app.view().notice ?? "", /恢復|重試/);
  fail = false;
  await h.app.setSwitch("native", "claude");
  assert.equal(h.app.view().notice, undefined);
});

it("Classroom Codex search goes to Router with the Classroom API Key whatever model its body names, and never to ChatGPT", async () => {
  const sample = fixture<{ path: string; body: Record<string, unknown> }>("codex-search/search-query.json");
  const found = { results: [{ query: "台中 近期活動", title: "台中爵士音樂節", url: "https://example.com/jazz", text: "十月在市民廣場舉行。" }] };
  await withFakeRouter(() => found, async (routerBaseUrl, routerCalls) => {
    const responses: Response[] = [];
    const targets: string[] = [];
    const h = harness(undefined, {
      send: async upstream => {
        targets.push(upstream.target);
        if (upstream.target === "router") responses.push(await sendRouter(upstream, routerBaseUrl));
      },
    });
    await h.app.start();
    await connect(h.app, "Student");
    await h.app.setSwitch("classroom");
    // Search is not a model request: Web Search is a switch on the Class Session, not a Session Model Allowlist entry.
    for (const model of ["", "not-allowed", "later", "VCRouter/vcr-auto"]) {
      await h.app.forward({ client: "codex", model, method: "POST", path: sample.path, body: JSON.stringify({ ...sample.body, model }) });
      const response = responses.pop()!;
      assert.equal(response.status, 200);
      assert.match((await response.json() as { output: string }).output, /台中爵士音樂節/);
      const call = routerCalls.pop()!;
      assert.deepEqual([call.path, call.headers.authorization, call.body], ["/v1/search", `Bearer ${KEY}`, { queries: ["台中 近期活動"] }]);
    }
    for (const client of ["codex", "claude"] as const) {
      await assert.rejects(h.app.forward({ client, model: "", method: "POST", path: client === "codex" ? "/v1/responses" : "/v1/alpha/search", body: "{}" }), /\(missing\).*不在課堂允許清單/);
    }
    assert.deepEqual(targets, ["router", "router", "router", "router"]);
    // Native search is untouched: it leaves for the student's own ChatGPT and Router hears nothing.
    await h.app.setSwitch("native");
    await h.app.forward({ client: "codex", model: "gpt-synthetic", method: "POST", path: sample.path, body: JSON.stringify(sample.body) });
    assert.equal(targets.at(-1), "chatgpt");
    assert.equal(h.sent().at(-1)?.target, "chatgpt");
    assert.equal(responses.length, 0);
    assert.equal(routerCalls.length, 0);
  });
});

describe("Abort Install", () => {
  function untilAborted(output: string, onOutput?: (output: string) => void, signal?: AbortSignal): Promise<CommandResult> {
    onOutput?.(output);
    return new Promise((resolve) => {
      signal?.addEventListener("abort", () => resolve({ output: `${output}\n已中止。\n`, exitCode: undefined, aborted: true }), { once: true });
    });
  }

  it("aborts a never-ending Course Install Action, keeps it uninstalled, and unblocks Stop", async () => {
    const { app, runCalls } = harness(undefined, {
      run: async (_cwd, _command, onOutput, signal) => runCalls.length === 1 ? untilAborted("serving\n", onOutput, signal) : "done\n",
    });
    await app.setProjectFolder("D:\\lesson");
    await connect(app, "Ada");
    app.prepare("demo");
    const installing = app.confirm();
    assert.equal(app.view().commandOutput, "serving\n");
    await assert.rejects(app.stop(), /安裝中/);
    assert.equal(app.view().commandRunning, true);
    app.abortInstall();
    await installing;
    const view = app.view();
    assert.equal(view.commandRunning, false);
    assert.equal(view.commandAborted, true);
    assert.equal(view.commandSucceeded, false);
    assert.match(view.commandOutput ?? "", /serving[\s\S]*已中止/);
    assert.deepEqual(view.installedActionIds ?? [], []);
    app.prepare("demo");
    await app.confirm();
    assert.equal(runCalls.length, 2);
    assert.equal(app.view().commandAborted, undefined);
    assert.deepEqual(app.view().installedActionIds, ["demo"]);
    await app.stop();
  });

  it("aborts an Environment Install, skips later tools, and re-detects what is actually installed", async () => {
    const { app, installCalls, probeCalls } = harness(undefined, {
      install: async (_tool, signal) => untilAborted("waiting for installer", undefined, signal),
      probe: async (tool) => tool === "uv" ? { readiness: "ready", version: "uv 0.5.1" } : { readiness: "missing" },
    });
    app.selectEnvironment(["uv", "git"]);
    const installing = app.confirmEnvironment();
    assert.equal(app.view().commandRunning, true);
    await new Promise((resolve) => setImmediate(resolve)); // 等 uv 的安裝程式真的開始
    app.abortInstall();
    await installing;
    assert.deepEqual(installCalls, ["uv"]);
    const view = app.view();
    assert.equal(view.commandRunning, false);
    assert.deepEqual(probeCalls, ["uv", "git", "node", "pwsh", "vscode", "gh"]);
    assert.equal(view.tools.find((tool) => tool.id === "uv")?.readiness, "ready");
    assert.match(view.environmentNotice ?? "", /已中止.*可能仍在執行/);
  });

  it("keeps the install lock and progress until the re-check after an Environment Install abort finishes", async () => {
    let aborted = false;
    let finishRecheck: () => void = () => {};
    const recheck = new Promise<void>((resolve) => { finishRecheck = resolve; });
    const { app } = harness(undefined, {
      install: async (_tool, signal) => untilAborted("waiting for installer", undefined, signal),
      probe: async () => {
        if (aborted) await recheck;
        return { readiness: "missing" };
      },
    });
    app.selectEnvironment(["uv", "git"]);
    const installing = app.confirmEnvironment();
    await new Promise((resolve) => setImmediate(resolve));
    aborted = true;
    const stopping = app.abortInstall();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(app.view().commandRunning, true);
    assert.equal(app.view().environmentInstalling, true);
    await assert.rejects(app.stop(), /安裝中/);
    finishRecheck();
    await stopping;
    assert.equal(app.view().commandRunning, false);
    await installing;
    assert.equal(app.view().environmentInstalling, false);
  });

  it("does nothing when no install is running", () => {
    const { app } = harness();
    app.abortInstall();
    assert.equal(app.view().commandRunning, false);
    assert.equal(app.view().commandAborted, undefined);
  });
});

describe("Environment Install logs", () => {
  const LOG_FOLDER = "C:\\VansPod\\InstallLogs\\2026-10-20_100000";

  it("logs one run: starts the log, records each tool's verification, and finishes it", async () => {
    const installed = new Set<EnvironmentToolId>();
    const { app, environmentLog } = harness(undefined, {
      probe: async (tool) => installed.has(tool) ? { readiness: "ready", version: tool } : { readiness: "missing" },
      install: async (tool) => { installed.add(tool); return { exitCode: 0, output: "", exitAccepted: true }; },
    });
    await app.setProjectFolder("D:\\lesson");
    app.selectEnvironment(["uv", "git"]);
    await app.confirmEnvironment();
    assert.deepEqual(environmentLog, ["start", "install uv", "verified uv ready", "install git", "verified git ready", "finish 完成"]);
    assert.equal(app.view().environmentLogFolder, LOG_FOLDER);
  });

  it("logs a failed install with its verification and the failure in the summary", async () => {
    const { app, environmentLog } = harness(undefined, {
      install: async () => ({ exitCode: 1, output: "boom", exitAccepted: false }),
    });
    await app.setProjectFolder("D:\\lesson");
    app.selectEnvironment(["git"]);
    await app.confirmEnvironment();
    assert.deepEqual(environmentLog.slice(0, 3), ["start", "install git", "verified git missing"]);
    assert.match(environmentLog.at(-1) ?? "", /^finish .*git 安裝失敗（結束碼 1）/);
    assert.equal(app.view().environmentLogFolder, LOG_FOLDER);
  });

  it("logs an aborted install", async () => {
    const { app, environmentLog } = harness(undefined, {
      install: async (_tool, signal) => new Promise((resolve) => {
        signal?.addEventListener("abort", () => resolve({ output: "partial", exitCode: undefined, aborted: true }), { once: true });
      }),
    });
    await app.setProjectFolder("D:\\lesson");
    app.selectEnvironment(["uv", "git"]);
    const installing = app.confirmEnvironment();
    await new Promise((resolve) => setImmediate(resolve));
    await app.abortInstall();
    await installing;
    assert.deepEqual(environmentLog, ["start", "install uv", "finish 已中止"]);
    assert.equal(app.view().environmentLogFolder, LOG_FOLDER);
  });

  it("still installs when the log cannot be started", async () => {
    const { app, installCalls } = harness(undefined, {
      startLog: async () => { throw new Error("disk full"); },
      probe: async () => ({ readiness: "ready" }),
    });
    await app.setProjectFolder("D:\\lesson");
    app.selectEnvironment(["uv"]);
    await app.confirmEnvironment();
    assert.deepEqual(installCalls, ["uv"]);
    assert.equal(app.view().environmentLogFolder, undefined);
  });

  it("opens this run's log folder", async () => {
    const { app, openedLogFolders } = harness(undefined, { probe: async () => ({ readiness: "ready" }) });
    await app.openEnvironmentLog();
    assert.deepEqual(openedLogFolders, [], "nothing to open before any install");
    await app.setProjectFolder("D:\\lesson");
    app.selectEnvironment(["uv"]);
    await app.confirmEnvironment();
    await app.openEnvironmentLog();
    assert.deepEqual(openedLogFolders, [LOG_FOLDER]);
  });
});

describe("VS Code Chat after Environment Install", () => {
  function vsCodeHarness() {
    let vsCodeInstalled = false;
    const starts: string[] = [];
    const detections: string[] = [];
    const runtime: ClientRouteRuntime = {
      async start(route) { starts.push(route); return { route, health: "green", origin: "http://127.0.0.1:47823" }; },
      async stop() {},
    };
    const h = harness(undefined, {
      detectClient: async (client) => {
        detections.push(client);
        return client === "codex" || (client === "vsCodeChat" && vsCodeInstalled);
      },
      clientRouteRuntime: runtime,
      vsCodeRouteSettings: {
        async initializeNative() { return { changed: false }; },
        async publish() { return { changed: false }; },
        async restore() { return { changed: false }; },
      },
      probe: async (tool) => tool === "vscode" && vsCodeInstalled
        ? { readiness: "ready", version: "1.95.0" }
        : { readiness: "missing" },
      install: async (tool) => {
        if (tool === "vscode") vsCodeInstalled = true;
        return { exitCode: 0, output: "" };
      },
    });
    return { ...h, starts, detections, installVsCodeElsewhere: () => { vsCodeInstalled = true; } };
  }

  it("re-detects VS Code Chat once VS Code verifies after install, so its route leaves gray without a reload", async () => {
    const { app, starts, detections } = vsCodeHarness();
    await app.start();
    await app.checkEnvironment();
    assert.equal(app.view().clientRoutes?.vsCodeChat.health, "gray");
    const codexBefore = app.view().clientRoutes?.codex;
    starts.length = 0;
    detections.length = 0;

    app.selectEnvironment(["vscode"]);
    await app.confirmEnvironment();

    assert.equal(app.view().clientRoutes?.vsCodeChat.health, "green");
    assert.deepEqual(detections, ["vsCodeChat"], "only VS Code Chat is re-detected");
    assert.deepEqual(starts, ["vsCodeChat"], "other Client Routes are not restarted");
    assert.deepEqual(app.view().clientRoutes?.codex, codexBefore);
  });

  it("re-detects VS Code Chat when a check finds VS Code newly ready", async () => {
    const { app, starts, detections, installVsCodeElsewhere } = vsCodeHarness();
    await app.start();
    await app.checkEnvironment();
    starts.length = 0;
    detections.length = 0;

    installVsCodeElsewhere();
    await app.checkEnvironment();

    assert.equal(app.view().clientRoutes?.vsCodeChat.health, "green");
    assert.deepEqual(detections, ["vsCodeChat"]);
    assert.deepEqual(starts, ["vsCodeChat"]);

    await app.checkEnvironment();
    assert.deepEqual(detections, ["vsCodeChat"], "an already detected VS Code is not re-detected on every check");
  });

  it("opens VS Code on the Project Folder when one is chosen, and alone when not", async () => {
    const { app, openedVsCode } = harness(undefined, { probe: async () => ({ readiness: "ready" }) });
    await app.checkEnvironment();

    await app.openVsCode();
    await app.setProjectFolder("D:\\lesson");
    await app.openVsCode();

    assert.deepEqual(openedVsCode, [undefined, "D:\\lesson"]);
  });

  it("does not open VS Code while it is not ready", async () => {
    const { app, openedVsCode } = harness(undefined, {
      probe: async (tool) => tool === "vscode" ? { readiness: "needsRepair" } : { readiness: "ready" },
    });
    await app.openVsCode();
    await app.checkEnvironment();
    await app.openVsCode();

    assert.deepEqual(openedVsCode, []);
  });

  it("does not re-detect clients when VS Code is still not ready after an install", async () => {
    const { app, detections } = vsCodeHarness();
    await app.start();
    await app.checkEnvironment();
    detections.length = 0;

    app.selectEnvironment(["uv"]);
    await app.confirmEnvironment();

    assert.deepEqual(detections, []);
    assert.equal(app.view().clientRoutes?.vsCodeChat.health, "gray");
  });
});

it("a course catalog that fails once while VansPod restarts is fetched again before startup finishes", async () => {
  const storage = createConnectionStorage(createMemorySecureStorage());
  const first = harness(undefined, { storage });
  await first.app.start();
  await connect(first.app, "Student");
  let attempts = 0;
  const restarted = harness(undefined, {
    storage,
    catalogFetch: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("course catalog failed");
      return { course_catalog_yaml: REMOTE_YAML };
    },
  });
  await restarted.app.start();
  assert.equal(attempts, 2);
  assert.deepEqual(restarted.app.view().catalog?.actions.map(action => action.title), ["安裝 demo"]);
  assert.doesNotMatch(renderPage(restarted.app.view()), /遠端清單不可用/);
});

it("a Classroom API Key refused while VansPod restarts is not retried", async () => {
  const storage = createConnectionStorage(createMemorySecureStorage());
  const first = harness(undefined, { storage });
  await first.app.start();
  await connect(first.app, "Student");
  let attempts = 0;
  const restarted = harness(undefined, {
    storage,
    catalogFetch: async () => { attempts += 1; throw new ClassroomKeyRejectedError("expired"); },
  });
  await restarted.app.start();
  assert.equal(attempts, 1);
  assert.match(renderPage(restarted.app.view()), /Classroom API Key 已過期，請按「清除連線」，再按「連線」，用老師給的新邀請碼登入。/);
});

describe("Session Model Allowlist while VansPod restarts", () => {
  type SavedRoutes = Awaited<ReturnType<ClientRouteSettingsStorage["load"]>>;
  const classroomRoutes = (): SavedRoutes => ({
    codex: { mode: "classroom", adapter: "responses" },
    claudeCode: { mode: "classroom", adapter: "responses" },
    vsCodeChat: { mode: "classroom", adapter: "responses" },
  });
  async function restartedClassroom(sessionModels: () => Promise<string[]>, codexHealth: () => "green" | "red" = () => "green") {
    const storage = createConnectionStorage(createMemorySecureStorage());
    const first = harness(undefined, { storage });
    await first.app.start();
    await connect(first.app, "Student");
    let saved = classroomRoutes();
    const runtime: ClientRouteRuntime = {
      async start(route) { return { route, health: route === "codex" ? codexHealth() : "green", origin: `http://127.0.0.1:${route === "claudeCode" ? 47822 : route === "vsCodeChat" ? 47823 : 47821}` }; },
      async stop() {},
    };
    const h = harness(undefined, {
      storage,
      sessionModels,
      detectClient: async () => true,
      clientRouteRuntime: runtime,
      clientRouteSettings: {
        async load() { return structuredClone(saved); },
        async save(next) { saved = structuredClone(next); },
      },
      vsCodeRouteSettings: {
        async initializeNative() { return { changed: false }; },
        async publish() { return { changed: false }; },
        async restore() { return { changed: false }; },
      },
    });
    await h.app.start();
    return { h, savedModes: () => Object.fromEntries(Object.entries(saved).map(([id, route]) => [id, route.mode])) };
  }
  const modes = (h: ReturnType<typeof harness>) =>
    Object.fromEntries(Object.entries(h.app.view().clientRoutes ?? {}).map(([id, route]) => [id, route.mode]));
  const allClassroom = { codex: "classroom", claudeCode: "classroom", vsCodeChat: "classroom" };

  it("models that fail once are fetched again and every Client Route returns to Classroom", async () => {
    let attempts = 0;
    const { h } = await restartedClassroom(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("session models failed");
      return ["lesson"];
    });
    assert.equal(attempts, 2);
    assert.deepEqual(h.app.view().allowedModels, ["lesson"]);
    assert.deepEqual(modes(h), allClassroom);
  });

  it("models that never load tell the student to press Update and keep every saved Classroom choice", async () => {
    const { h, savedModes } = await restartedClassroom(async () => { throw new Error("session models failed"); });
    assert.match(renderPage(h.app.view()), /無法載入課堂模型，請按「↻ 更新」再試。/);
    assert.deepEqual(modes(h), { codex: "native", claudeCode: "native", vsCodeChat: "native" });
    assert.deepEqual(savedModes(), allClassroom);
  });

  it("pressing Update once models load returns every Client Route the student left alone to Classroom", async () => {
    let online = false;
    const { h, savedModes } = await restartedClassroom(async () => {
      if (!online) throw new Error("session models failed");
      return ["lesson"];
    });
    await h.app.setSwitch("native", "claude");
    online = true;
    await h.app.reloadAllowlist();
    assert.deepEqual(modes(h), { codex: "classroom", claudeCode: "native", vsCodeChat: "classroom" });
    assert.deepEqual(savedModes(), { codex: "classroom", claudeCode: "native", vsCodeChat: "classroom" });
    assert.doesNotMatch(renderPage(h.app.view()), /無法載入課堂模型/);
  });

  it("a Client Route the student switches to Native while models are missing stays Native after a restart", async () => {
    const { h, savedModes } = await restartedClassroom(async () => { throw new Error("session models failed"); });
    await h.app.setSwitch("native", "claude");
    assert.deepEqual(savedModes(), { codex: "classroom", claudeCode: "native", vsCodeChat: "classroom" });
  });

  it("a Client Route the student tries to switch to Classroom before models load still returns on Update", async () => {
    let online = false;
    const { h } = await restartedClassroom(async () => {
      if (!online) throw new Error("session models failed");
      return ["lesson"];
    });
    await h.app.setSwitch("classroom", "codex");
    online = true;
    await h.app.reloadAllowlist();
    assert.deepEqual(modes(h), allClassroom);
  });

  it("a Client Route that turned red stays Native on Update without a misleading notice", async () => {
    let online = false;
    let codexHealth: "green" | "red" = "green";
    const { h, savedModes } = await restartedClassroom(async () => {
      if (!online) throw new Error("session models failed");
      return ["lesson"];
    }, () => codexHealth);
    codexHealth = "red";
    online = true;
    await h.app.reloadAllowlist();
    assert.deepEqual(modes(h), { codex: "native", claudeCode: "classroom", vsCodeChat: "classroom" });
    assert.deepEqual(savedModes(), { codex: "native", claudeCode: "classroom", vsCodeChat: "classroom" });
    assert.doesNotMatch(renderPage(h.app.view()), /目前無法切換 Classroom/);
  });
});

describe("Local Tool Access", () => {
  const deviceAt = (url: string) => createDeviceConnection({ url, device: "ALICE-LAPTOP", handle: async () => ({ ok: true, result: {} }), retry: { firstMs: 20, maxMs: 80 } });

  it("is off at start, connects as a Device with the Classroom API Key when turned on, and disconnects when turned off", async () => {
    await withFakeRelay(async relay => {
      const h = harness(undefined, { device: deviceAt(relay.url) });
      await h.app.start();
      await connect(h.app, "Alice");
      assert.equal(h.app.view().localTools?.on, false);
      assert.match(renderRemoteAgentPage(h.app.view()), /允許 Agent 使用這台電腦/);
      await new Promise(resolve => setTimeout(resolve, 30));
      assert.equal(relay.connections.length, 0);
      await h.app.setLocalToolAccess(true);
      const link = await relay.nextConnection();
      assert.deepEqual(await link.accept(), { type: "hello", api_key: KEY, device: "ALICE-LAPTOP" });
      for (let i = 0; i < 100 && h.app.view().localTools?.state !== "connected"; i++) await new Promise(resolve => setTimeout(resolve, 5));
      const view = h.app.view();
      assert.deepEqual(view.localTools, { on: true, state: "connected", device: "ALICE-LAPTOP", displayName: "Alice", loginMethod: "nickname" });
      const page = renderRemoteAgentPage(view);
      assert.match(page, /Alice/);
      assert.match(page, /ALICE-LAPTOP/);
      assert.doesNotMatch(page, new RegExp(KEY));
      await h.app.setLocalToolAccess(false);
      assert.equal(await link.closed, 1000);
      assert.equal(h.app.view().localTools?.on, false);
    });
  });

  it("clearing the class connection turns it off and disconnects", async () => {
    await withFakeRelay(async relay => {
      const h = harness(undefined, { device: deviceAt(relay.url) });
      await h.app.start();
      await connect(h.app, "Alice");
      await h.app.setLocalToolAccess(true);
      const link = await relay.nextConnection();
      await link.accept();
      await h.app.clearConnection();
      assert.equal(await link.closed, 1000);
      assert.equal(h.app.view().localTools?.on, false);
      await new Promise(resolve => setTimeout(resolve, 60));
      assert.equal(relay.connections.length, 1);
    });
  });

  it("shows the waiting Local Tool Approval on the page, and the first decision from the page wins", async () => {
    await withProject({}, async folder => {
      await withFakeRelay(async relay => {
        const approvals = createApprovalQueue();
        const device = createDeviceConnection({
          url: relay.url, device: "ALICE-LAPTOP", retry: { firstMs: 20, maxMs: 80 },
          handle: createLocalTools({ projectFolder: () => folder, system: SYSTEM, approver: approvals }),
        });
        const h = harness(undefined, { device, approvals });
        try {
        await h.app.start();
        await connect(h.app, "Alice");
        await h.app.setLocalToolAccess(true);
        const link = await relay.nextConnection();
        await link.accept();
        const first = link.call("write_file", { path: "hello.py", content: "print('<hi>')\n" }, "w1");
        let view = h.app.view();
        for (let i = 0; i < 200 && !view.localTools?.approval; i++) { await new Promise(resolve => setTimeout(resolve, 5)); view = h.app.view(); }
        const second = link.call("write_file", { path: "later.py", content: "x" }, "w2");
        for (let i = 0; i < 200 && view.localTools?.approval?.waiting !== 1; i++) { await new Promise(resolve => setTimeout(resolve, 5)); view = h.app.view(); }
        const approval = view.localTools!.approval!;
        assert.equal(approval.tool, "write_file");
        assert.match(approval.title, /hello\.py/);
        assert.equal(approval.body, "print('<hi>')\n");
        assert.equal(approval.folder, folder);
        assert.equal(approval.device, "ALICE-LAPTOP");
        assert.equal(approval.waiting, 1);
        assert.ok(approval.secondsLeft > 110 && approval.secondsLeft <= 120);
        const page = renderRemoteAgentPage(view);
        assert.match(page, /hello\.py/);
        assert.match(page, /print\(&#39;&lt;hi&gt;&#39;\)/);
        assert.match(page, /還有 1 個/);
        assert.match(page, new RegExp(`name="id" value="${approval.id}"`));
        assert.equal(h.app.decideLocalToolApproval(approval.id, "approve"), true);
        assert.equal(h.app.decideLocalToolApproval(approval.id, "deny"), false);
        assert.equal((await first).ok, true);
        assert.equal(await fs.readFile(path.join(folder, "hello.py"), "utf8"), "print('<hi>')\n");
        await h.app.setLocalToolAccess(false);
        const denied = await second;
        assert.equal(denied.error, "denied");
        assert.match(String(denied.message), /學生關閉了「允許 Agent 使用這台電腦」/);
        assert.equal(h.app.view().localTools?.approval, undefined);
        assert.deepEqual(await fs.readdir(folder), ["hello.py"]);
        } finally { device.stop(); }
      });
    });
  });

  it("marks a read outside the Project Folder with 「專案資料夾外」 on the page approval", async () => {
    await withProject({ "outside/notes.txt": "hi\n", "project/main.py": "" }, async parent => {
      await withFakeRelay(async relay => {
        const approvals = createApprovalQueue();
        const device = createDeviceConnection({
          url: relay.url, device: "ALICE-LAPTOP", retry: { firstMs: 20, maxMs: 80 },
          handle: createLocalTools({ projectFolder: () => path.join(parent, "project"), system: SYSTEM, approver: approvals }),
        });
        const h = harness(undefined, { device, approvals });
        try {
        await h.app.start();
        await connect(h.app, "Alice");
        await h.app.setLocalToolAccess(true);
        const link = await relay.nextConnection();
        await link.accept();
        const read = link.call("read_file", { path: "../outside/notes.txt" }, "r1");
        let view = h.app.view();
        for (let i = 0; i < 200 && !view.localTools?.approval; i++) { await new Promise(resolve => setTimeout(resolve, 5)); view = h.app.view(); }
        const approval = view.localTools!.approval!;
        assert.equal(approval.tool, "read_file");
        assert.equal(approval.outside, true);
        assert.match(renderRemoteAgentPage(view), /專案資料夾外/);
        assert.equal(h.app.decideLocalToolApproval(approval.id, "approve"), true);
        assert.equal(((await read).result as { content: string }).content, "hi\n");
        } finally { device.stop(); }
      });
    });
  });

  it("shows each Local Tool call in the Remote Agent Log with how it was approved, and the page stops a running command", async () => {
    await withProject({ "main.py": "print(1)\n" }, async folder => {
      await withFakeRelay(async relay => {
        const approvals = createApprovalQueue();
        const remoteAgentLog = createRemoteAgentLog();
        let chosen: string | undefined;
        const device = createDeviceConnection({
          url: relay.url, device: "ALICE-LAPTOP", retry: { firstMs: 20, maxMs: 80 },
          handle: createLocalTools({ projectFolder: () => chosen, system: { ...SYSTEM, gitBash: findGitBash }, approver: approvals, log: remoteAgentLog }),
        });
        const h = harness(undefined, { device, approvals, remoteAgentLog });
        try {
        await h.app.start();
        await connect(h.app, "Alice");
        await h.app.setLocalToolAccess(true);
        const link = await relay.nextConnection();
        await link.accept();
        assert.deepEqual(h.app.view().localTools?.log, { entries: [], dropped: 0 });
        const refused = await link.call("read_file", { path: "main.py" });
        assert.equal(refused.error, "no_project_folder");
        chosen = folder;
        const read = await link.call("read_file", { path: "main.py" });
        const reply = link.call("bash", { command: "echo hi; sleep 30" }, "b1");
        let view = h.app.view();
        for (let i = 0; i < 200 && !view.localTools?.approval; i++) { await new Promise(resolve => setTimeout(resolve, 5)); view = h.app.view(); }
        assert.equal(view.localTools!.approval!.body, "echo hi; sleep 30");
        assert.deepEqual(view.localTools!.log!.entries.map(entry => [entry.tool, entry.target, entry.state, entry.approval]), [
          ["bash", "echo hi; sleep 30", "waiting", "none"],
          ["read_file", "main.py", "done", "none"],
          ["read_file", "main.py", "refused", "refused"],
        ]);
        assert.deepEqual(view.localTools!.log!.entries[1]!.reply, { ok: true, result: read.result });
        assert.equal(view.localTools!.log!.entries[2]!.reply?.ok === false && view.localTools!.log!.entries[2]!.reply.message, refused.message);
        h.app.decideLocalToolApproval(view.localTools!.approval!.id, "approve");
        for (let i = 0; i < 400 && view.localTools?.log?.entries[0]?.approval !== "approved"; i++) { await new Promise(resolve => setTimeout(resolve, 5)); view = h.app.view(); }
        const running = view.localTools!.log!.entries[0]!;
        assert.equal(running.state, "running");
        await new Promise(resolve => setTimeout(resolve, 300));
        assert.equal(h.app.stopRemoteAgentCommand(running.id), true);
        const answer = await reply;
        assert.equal((answer.result as Record<string, unknown>).stopped, true);
        const stopped = h.app.view().localTools!.log!.entries[0]!;
        assert.equal(stopped.state, "stopped");
        assert.deepEqual(stopped.reply, { ok: true, result: answer.result });
        assert.equal(h.app.stopRemoteAgentCommand(running.id), false);
        } finally { device.stop(); }
      });
    });
  });

  it("Auto Approval approves the waiting call and the next ones without the student, keeps an exception, and ends with the switch", async () => {
    await withProject({}, async folder => {
      await withFakeRelay(async relay => {
        const approvals = createApprovalQueue();
        const remoteAgentLog = createRemoteAgentLog();
        const device = createDeviceConnection({
          url: relay.url, device: "ALICE-LAPTOP", retry: { firstMs: 20, maxMs: 80 },
          handle: createLocalTools({ projectFolder: () => folder, system: SYSTEM, approver: approvals, log: remoteAgentLog }),
        });
        const h = harness(undefined, { device, approvals, remoteAgentLog });
        try {
        await h.app.start();
        await connect(h.app, "Alice");
        assert.equal(h.app.startAutoApproval("10"), false, "Auto Approval needs Local Tool Access on");
        assert.equal(h.app.view().localTools?.autoApproval, undefined);
        await h.app.setLocalToolAccess(true);
        const link = await relay.nextConnection();
        await link.accept();
        const first = link.call("write_file", { path: "a.py", content: "a" }, "a");
        for (let i = 0; i < 200 && !h.app.view().localTools?.approval; i++) await new Promise(resolve => setTimeout(resolve, 5));
        assert.equal(h.app.startAutoApproval("10"), true);
        assert.equal((await first).ok, true);
        const auto = h.app.view().localTools!.autoApproval!;
        assert.equal(auto.label, "10 分鐘");
        assert.ok(auto.secondsLeft! > 590 && auto.secondsLeft! <= 600);
        assert.equal((await link.call("write_file", { path: "b.py", content: "b" }, "b")).ok, true);
        assert.deepEqual((await fs.readdir(folder)).sort(), ["a.py", "b.py"]);
        assert.deepEqual(h.app.view().localTools!.log!.entries.map(entry => [entry.target, entry.approval]), [["b.py", "auto"], ["a.py", "auto"]]);
        const secret = link.call("write_file", { path: ".env", content: "KEY=1" }, "env");
        let view = h.app.view();
        for (let i = 0; i < 200 && !view.localTools?.approval; i++) { await new Promise(resolve => setTimeout(resolve, 5)); view = h.app.view(); }
        assert.equal(view.localTools!.approval!.exception, "碰到機密檔案");
        h.app.stopAutoApproval();
        assert.equal(h.app.view().localTools?.autoApproval, undefined);
        assert.equal(h.app.startAutoApproval("until_off"), true);
        assert.deepEqual(h.app.view().localTools?.autoApproval, { label: "直到關閉開關" });
        await h.app.setLocalToolAccess(false);
        assert.equal((await secret).error, "denied");
        assert.equal(h.app.view().localTools?.autoApproval, undefined);
        assert.deepEqual((await fs.readdir(folder)).sort(), ["a.py", "b.py"]);
        } finally { device.stop(); }
      });
    });
  });

  for (const [name, code] of [["REFUSED", 4401], ["BAD_HELLO", 4400], ["REPLACED", 4409]] as const) {
    it(`Auto Approval ends when the relay turns Local Tool Access off by itself (${name})`, async () => {
      await withProject({}, async folder => {
        await withFakeRelay(async relay => {
          const approvals = createApprovalQueue();
          const device = createDeviceConnection({
            url: relay.url, device: "ALICE-LAPTOP", retry: { firstMs: 20, maxMs: 80 },
            handle: createLocalTools({ projectFolder: () => folder, system: SYSTEM, approver: approvals }),
          });
          const h = harness(undefined, { device, approvals });
          try {
          await h.app.start();
          await connect(h.app, "Alice");
          await h.app.setLocalToolAccess(true);
          const link = await relay.nextConnection();
          await link.accept();
          for (let i = 0; i < 200 && h.app.view().localTools?.state !== "connected"; i++) await new Promise(resolve => setTimeout(resolve, 5));
          assert.equal(h.app.startAutoApproval("until_off"), true);
          const secret = link.call("write_file", { path: ".env", content: "KEY=1" }, "env", 500);
          for (let i = 0; i < 200 && !approvals.shown(); i++) await new Promise(resolve => setTimeout(resolve, 5));
          link.close(code, "bye");
          for (let i = 0; i < 200 && h.app.view().localTools?.on !== false; i++) await new Promise(resolve => setTimeout(resolve, 5));
          assert.equal(h.app.view().localTools?.on, false);
          assert.equal(approvals.autoApproval(), undefined);
          assert.equal(h.app.view().localTools?.autoApproval, undefined);
          assert.equal(approvals.shown(), undefined);
          secret.catch(() => undefined);
          } finally { device.stop(); }
        });
      });
    });
  }

  it("turning the switch off denies every waiting approval before it disconnects", async () => {
    await withProject({}, async folder => {
      await withFakeRelay(async relay => {
        const approvals = createApprovalQueue();
        const device = createDeviceConnection({
          url: relay.url, device: "ALICE-LAPTOP", retry: { firstMs: 20, maxMs: 80 },
          handle: createLocalTools({ projectFolder: () => folder, system: SYSTEM, approver: approvals }),
        });
        const h = harness(undefined, { device, approvals });
        try {
        await h.app.start();
        await connect(h.app, "Alice");
        await h.app.setLocalToolAccess(true);
        const link = await relay.nextConnection();
        await link.accept();
        const replies = ["a.py", "b.py", "c.py"].map(name => link.call("write_file", { path: name, content: name }, name));
        for (let i = 0; i < 200 && approvals.shown()?.waiting !== 2; i++) await new Promise(resolve => setTimeout(resolve, 5));
        await h.app.setLocalToolAccess(false);
        for (const reply of await Promise.all(replies)) assert.equal(reply.error, "denied");
        assert.equal(await link.closed, 1000);
        assert.equal(approvals.shown(), undefined);
        assert.deepEqual(await fs.readdir(folder), []);
        } finally { device.stop(); }
      });
    });
  });

  it("the full-body route answers the whole body of the shown approval only, so the student can read all of it", async () => {
    const approvals = createApprovalQueue();
    const h = harness(undefined, { approvals });
    await h.app.start();
    const body = `${"a".repeat(20_000)}TAIL`;
    const control = new AbortController();
    const first = approvals.request({ tool: "bash", title: "在 Git Bash 執行指令", body, target: "echo", folder: "D:\\lesson" }, control.signal);
    const waiting = approvals.request({ tool: "write_file", title: "寫入新檔案 b.py", body: "later", target: "b.py", folder: "D:\\lesson" }, control.signal);
    const shown = approvals.shown()!;
    assert.deepEqual(localToolApprovalBodyResponse(h.app, shown.id), { status: 200, body: { id: shown.id, body } });
    assert.equal(localToolApprovalBodyResponse(h.app, "approval-2").status, 404);
    assert.equal(localToolApprovalBodyResponse(h.app, "").status, 404);
    h.app.decideLocalToolApproval(shown.id, "deny");
    assert.equal(localToolApprovalBodyResponse(h.app, shown.id).status, 404);
    control.abort();
    await Promise.all([first, waiting]);
  });

  it("a new Nickname Redeem denies every waiting approval before it turns Local Tool Access off", async () => {
    await withProject({}, async folder => {
      await withFakeRelay(async relay => {
        const approvals = createApprovalQueue();
        const device = createDeviceConnection({
          url: relay.url, device: "ALICE-LAPTOP", retry: { firstMs: 20, maxMs: 80 },
          handle: createLocalTools({ projectFolder: () => folder, system: SYSTEM, approver: approvals }),
        });
        const h = harness(undefined, { device, approvals });
        try {
        await h.app.start();
        await connect(h.app, "Alice");
        await h.app.setLocalToolAccess(true);
        const link = await relay.nextConnection();
        await link.accept();
        const replies = ["a.py", "b.py"].map(name => link.call("write_file", { path: name, content: name }, name));
        for (let i = 0; i < 200 && approvals.shown()?.waiting !== 1; i++) await new Promise(resolve => setTimeout(resolve, 5));
        await connect(h.app, "Alice");
        for (const reply of await Promise.all(replies)) assert.equal(reply.error, "denied");
        assert.equal(await link.closed, 1000);
        assert.equal(approvals.shown(), undefined);
        assert.equal(h.app.view().localTools?.on, false);
        assert.deepEqual(await fs.readdir(folder), []);
        } finally { device.stop(); }
      });
    });
  });

  it("stays off without a class connection and tells the student to connect first", async () => {
    await withFakeRelay(async relay => {
      const h = harness(undefined, { device: deviceAt(relay.url) });
      await h.app.start();
      await h.app.setLocalToolAccess(true);
      assert.equal(h.app.view().localTools?.on, false);
      assert.match(h.app.view().localTools?.message ?? "", /請先在「教室設定」按「連線」/);
      await new Promise(resolve => setTimeout(resolve, 30));
      assert.equal(relay.connections.length, 0);
    });
  });

  it("starting Auto Approval while Local Tool Access is off tells the student to turn it on first", async () => {
    await withFakeRelay(async relay => {
      const h = harness(undefined, { device: deviceAt(relay.url), approvals: createApprovalQueue() });
      await h.app.start();
      await connect(h.app, "Alice");
      assert.equal(h.app.startAutoApproval("10"), false);
      assert.equal(h.app.view().localTools?.message, "請先打開「允許 Agent 使用這台電腦」，才能自動允許。");
      assert.match(renderRemoteAgentPage(h.app.view()), /請先打開「允許 Agent 使用這台電腦」，才能自動允許。/);
    });
  });
});
