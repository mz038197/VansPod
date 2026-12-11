import { createHash } from "node:crypto";
import { VERSION as APP_VERSION } from "./version";
import { escapeHtml } from "./html";
import { resolveAppearance } from "./appearance";
import { installProgressScript } from "./installProgress";
import { environmentProgressScript } from "./environmentProgress";
import { settingsActionsScript } from "./settingsActions";
import { approvalFullScript, modelStatusScript } from "./modelStatus";
import { classroomUpdateControl, classroomUpdateStyles, classroomUpdateScript } from "./classroomUpdate";
import { connectionMascot, connectionMascotStyles, connectionMascotScript, fittedPatrol } from "./connectionMascot";
import { clientIcons } from "./clientIcons";
import { environmentIcons } from "./environmentIcons";
import {
  AUTO_APPROVAL_DURATIONS,
  COPIED_KEY_NOTICE,
  type ClassroomAppView,
  type LocalToolAccessView,
  type EnvironmentInstallProgress,
  type EnvironmentPreparationReport,
  type EnvironmentInstallStage,
  type EnvironmentReadiness,
} from "./classroomApp";
import { CAPTURE_LIMIT, type CaptureList } from "./promptCapture";
import { APPROVAL_TIMEOUT_MS, OUTSIDE_PROJECT_FOLDER_LABEL } from "./localToolApproval";
import { logEntryResponse, logListStatus, REMOTE_AGENT_LOG_STYLES, remoteAgentLogBlock, remoteAgentLogScript } from "./remoteAgentLogView";
import { INSPECTOR_STYLES, inspectorBody, inspectorScript } from "./inspectorView";
import { UPDATE_BUTTON, VERSION_UPDATE_STYLES } from "./versionUpdateView";
import { POWER_MENU_STYLES, powerMenu, powerMenuScript } from "./powerMenuView";
import {
  actionKindLabel,
  type InstallAction,
  type LessonSnippet,
} from "./courseCatalog";

const PRODUCT = "VansPod";
const VERSION = `v${APP_VERSION}`;

const COPY_ICON = `<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`;
const MOON = `<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M21 14.5A8.5 8.5 0 1 1 9.5 3a7 7 0 0 0 11.5 11.5z"/></svg>`;
const SUN = `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4" fill="currentColor"/><path stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5 5l1.4 1.4M17.6 17.6 19 19M19 5l-1.4 1.4M6.4 17.6 5 19"/></svg>`;


function locked(view: ClassroomAppView): string {
  return view.commandRunning ? " disabled" : "";
}

function clientLabel(client: "codex" | "claude" | "vscode"): string {
  if (client === "codex") return "Codex";
  if (client === "claude") return "Claude Code CLI";
  return "VS Code";
}

function restartHtml(view: ClassroomAppView): string {
  const clients = view.modelRestart ?? [];
  const routes = clients.filter((client) => client !== "vscode");
  const parts: string[] = [];
  if (routes.length > 0) {
    const names = routes.map((client) => clientLabel(client));
    const joined =
      names.length === 1
        ? names[0]
        : `${names.slice(0, -1).join("、")} 與 ${names[names.length - 1]}`;
    parts.push(`<p>設定幫你更新好了，${escapeHtml(joined)} 還在裝睡。重新開啟 ${escapeHtml(joined)} 後生效，披風可不包叫醒服務。</p>`);
  }
  if (clients.includes("vscode")) {
    parts.push(`<p>設定幫你更新好了，VS Code 還在裝睡。請完全退出 VS Code 再打開，不要只重載視窗。別敷衍牠，牠真的會繼續睡。</p>`);
  }
  return parts.length ? `<div class="model-update" role="status" data-restart-clients="${clients.join(",")}"><svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7v2"/></svg><div>${parts.join("")}</div></div>` : "";
}

function statusWord(view: ClassroomAppView): string {
  if (!view.connected) return "未連線";
  return view.mode === "classroom" ? "Classroom" : "Native";
}

function notices(view: ClassroomAppView): string {
  const notice = view.notice && view.notice !== view.connectionNotice ? `<p class="notice">${escapeHtml(view.notice)}</p>` : "";
  const running = view.commandRunning ? `<p class="running">執行中</p>` : "";
  return `${notice}${running}`;
}

function connectionFeedback(view: ClassroomAppView): string {
  const original = view.connectionError || view.connectionNotice || (view.detail !== "Classroom API Key 已設定。" ? view.detail : "");
  const message = original === COPIED_KEY_NOTICE
    ? "複製好了！API Key 不是群組伴手禮，別發給不信任的人喔。" : original;
  const feedback = `<div class="connection-feedback">${message ? `<div class="${view.connectionError ? "connection-error" : "connection-message"}" role="${view.connectionError ? "alert" : "status"}"><svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="9"/><path d="M12 7v6M12 15v2"/></svg><p>${escapeHtml(message)}</p></div>` : ""}</div>`;
  return feedback;
}

/** While VansPod waits for the browser: a link to the Authorization Page, for when the browser did not open. */
function authorizeLink(view: ClassroomAppView): string {
  return view.connecting && view.authorizeUrl
    ? `<p class="hint"><a href="${escapeHtml(view.authorizeUrl)}" target="_blank" rel="noopener">如果瀏覽器沒有打開，請點這裡</a></p>`
    : "";
}

/** The 連線 card of a connected student. Before the student connects, connectionGate takes its place. */
function connectInner(view: ClassroomAppView): string {
  if (!view.canCopyKey) return "";
  const off = locked(view);
  return `<form method="post" action="/copy">
        <button type="submit"${off}>複製 Classroom API Key</button>
      </form>
      <form method="post" action="/clear">
        <button type="submit" class="quiet"${off}>清除連線</button>
      </form>${authorizeLink(view)}${connectionFeedback(view)}`;
}

const CONNECTION_STEPS = `<ol class="connection-steps"><li>準備好老師給的<b>邀請碼</b></li><li>按「連線」，瀏覽器會打開登入頁</li><li>輸入邀請碼，選<b>暱稱</b>或 <b>Google</b> 登入</li></ol>`;

/**
 * Before the student connects, the 連線 card fills the first row: the Connection Gate.
 * The model card stays hidden, because every Client Route is Native until the student connects.
 * The restart reminder stays here, so the student still sees it after 清除連線.
 */
/**
 * Before the student connects, the model card shows only when something there needs the student:
 * a failed (red) Client Route, or an adapter message. The card holds 重新載入 to retry.
 */
function modelCardNeeded(view: ClassroomAppView): boolean {
  if (view.canCopyKey || view.adapterNotice) return true;
  return (["codex", "claude", "vscode"] as const).some((client) => clientLight(view, client).health === "red");
}

function connectionGate(view: ClassroomAppView): string {
  const feedback = connectionFeedback(view);
  const body = view.connecting
    ? `<span class="connection-spinner" aria-hidden="true"></span><h2 class="connection-gate-title" role="status">請在瀏覽器完成登入</h2>${authorizeLink(view)}${feedback}`
    : `<img class="connection-gate-mascot" src="/fadou-superhero.png" alt=""><h2 class="connection-gate-title">先連線課堂</h2>${feedback}${CONNECTION_STEPS}`;
  const action = view.connecting
    ? `<form method="post" action="/connect-cancel"><button type="submit" class="quiet">取消</button></form>`
    : `<form method="post" action="/connect"><button type="submit" class="go"${locked(view)}>連線</button></form>`;
  // With the model card shown, the restart reminder stays there.
  const restart = modelCardNeeded(view) ? "" : restartHtml(view);
  return `<section class="tile settings-card connection-gate" data-setting="連線">${body}${restart}<div class="settings-actions">${action}</div></section>`;
}

function folderInner(view: ClassroomAppView): string {
  const value = view.projectFolder ? ` value="${escapeHtml(view.projectFolder)}"` : "";
  const off = locked(view);
  const note = view.installNotice
    ? `<p class="hint">${escapeHtml(view.installNotice)}</p>`
    : "";
  return `<form class="stack" method="post" action="/project-folder">
      <label>專案資料夾 <input name="project_folder" autocomplete="off"${value}${off}></label>
      <button type="submit" class="go"${off}>設定專案資料夾</button>
      ${note}
    </form>`;
}

function modelInner(view: ClassroomAppView): string {
  const off = locked(view);
  const models = view.allowedModels ?? (view.modelId ? [view.modelId] : []);
  const list = models.length
    ? `<ul class="allowed-model-list">${models.map(id => `<li>${escapeHtml(id)}</li>`).join("")}</ul>`
    : `<p class="hint">${view.connected ? "這堂課尚無可用模型。" : "連線課堂後可查看。"}</p>`;
  return `
    ${restartHtml(view)}
    ${adapterForms(view)}
    <details class="allowed-models"><summary>老師允許的模型 <span>${models.length}</span></summary>${list}</details>
    <form method="post" action="/reload">
      <button type="submit" class="quiet"${off}>重新載入</button>
    </form>`;
}

function clientRoute(view: ClassroomAppView, client: "codex" | "claude" | "vscode") {
  return client === "codex" ? view.clientRoutes?.codex : client === "claude" ? view.clientRoutes?.claudeCode : view.clientRoutes?.vsCodeChat;
}

function clientLight(view: ClassroomAppView, client: "codex" | "claude" | "vscode") {
  const route = clientRoute(view, client);
  const detected = client === "vscode" ? route?.health !== "gray" : view.detectedClients?.[client] ?? false;
  const health = route && route.health !== "gray" ? route.health : detected ? "green" : "gray";
  const healthText = health === "red" ? "入口失敗" : health === "yellow" ? "等待重開" : health === "green" ? "可用" : "未偵測";
  const status = `${clientLabel(client)} ${route && route.health !== "gray" ? healthText : detected ? "已偵測" : "未偵測"}`;
  const lightClass = health === "green" ? " detected" : health === "red" || health === "yellow" ? ` health-${health}` : "";
  return { health, className: `client-light${lightClass}`, status };
}

/**
 * The connection state the page shows. The browser callback, 取消 and the 10-minute timeout change it
 * outside any page action, so the status poll reloads the page when it changes.
 */
function connectionKey(view: ClassroomAppView): string {
  const state = view.connected ? "connected" : view.connecting ? "connecting" : "none";
  // The messages go in as a hash, so the page does not show their text twice.
  const messages = createHash("sha256").update(JSON.stringify([view.connectionError ?? "", view.connectionNotice ?? ""])).digest("hex").slice(0, 12);
  return `${state}:${messages}`;
}

export function modelStatus(view: ClassroomAppView) {
  return {
    connection: connectionKey(view),
    lights: { codex: clientLight(view, "codex"), claude: clientLight(view, "claude"), vscode: clientLight(view, "vscode") },
    restart: restartHtml(view),
    ...(view.localTools ? { localTools: { on: view.localTools.on, status: remoteStatus(view), approval: approvalStatus(view.localTools.approval, Boolean(view.localTools.autoApproval)), ...(view.localTools.log ? { log: logListStatus(view.localTools.log) } : {}) } } : {}),
  };
}

type LocalApproval = NonNullable<NonNullable<ClassroomAppView["localTools"]>["approval"]>;

// The poll redraws the card only when the shown approval, the count or Auto Approval changes; the seconds and the bar change every poll.
function approvalStatus(approval: LocalApproval | undefined, auto: boolean) {
  return approval ? { key: approvalKey(approval, auto), secondsLeft: approval.secondsLeft, bar: approvalBarWidth(approval), html: approvalBlock(approval, auto) } : null;
}

function approvalBarWidth(approval: LocalApproval): string {
  const total = APPROVAL_TIMEOUT_MS / 1000;
  return `${Math.round(Math.min(1, Math.max(0, approval.secondsLeft / total)) * 1000) / 10}%`;
}

function approvalKey(approval: LocalApproval, auto: boolean): string {
  return `${approval.id}:${approval.waiting}${auto ? ":auto" : ""}`;
}

const BOLT = `<svg class="auto-bolt" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M13 2 4 14h7l-1 8 9-12h-7z"/></svg>`;

/** The 自動允許 ▾ menu on the approval card. Each item opens the reminder dialog; only 確定打開 starts Auto Approval. */
function autoApprovalMenu(): string {
  const items = Object.entries(AUTO_APPROVAL_DURATIONS)
    .map(([duration, { label }]) => `<button type="button" role="menuitem" data-auto-approval="${duration}">${escapeHtml(label)}</button>`).join("");
  return `<details class="auto-menu"><summary class="auto-menu-button">自動允許 ▾</summary><div class="auto-menu-list" role="menu">${items}</div></details>`;
}

const NO_APPROVAL = `<div data-local-approval hidden></div>`;

/**
 * The page sends the approval on every status poll, so a long body is cut here.
 * 「顯示全部」 loads the full body from GET /local-tool-approval-body. The Approval Popup has its own view.
 */
const MAX_SHOWN_BODY = 10_000;

function shownBody(body: string): { text: string; cut: boolean } {
  const chars = Array.from(body);
  if (chars.length <= MAX_SHOWN_BODY) return { text: body, cut: false };
  return {
    text: `${chars.slice(0, MAX_SHOWN_BODY).join("")}
…（內容太長，頁面只顯示前 ${MAX_SHOWN_BODY.toLocaleString("en-US")} 個字元，共 ${chars.length.toLocaleString("en-US")} 個字元。）`,
    cut: true,
  };
}

/** The answer of GET /local-tool-approval-body?id=...: the full body of the shown approval, or 404. */
export function localToolApprovalBodyResponse(app: { localToolApprovalBody(id: string): string | undefined }, id: string): { status: number; body: { id: string; body: string } | { error: string } } {
  const body = app.localToolApprovalBody(id);
  return body === undefined ? { status: 404, body: { error: "這個確認已經結束。" } } : { status: 200, body: { id, body } };
}

// Local Tool Approval on the page (ADR 0013). No text field and no autofocus, so Enter cannot approve.
function approvalBodyHtml(approval: LocalApproval): string {
  const { text, cut } = shownBody(approval.body);
  const more = cut ? `<button type="button" class="local-approval-full" data-approval-full="${escapeHtml(approval.id)}">顯示全部</button>` : "";
  return `<pre class="local-approval-body">${escapeHtml(text)}</pre>${more}`;
}

// During Auto Approval only exceptions are shown: the card says why, and has no 自動允許 ▾ (ADR 0014).
function approvalBlock(approval: LocalApproval | undefined, auto: boolean): string {
  if (!approval) return NO_APPROVAL;
  const waiting = approval.waiting > 0 ? `<span class="remote-chip local-approval-queue">還有 ${approval.waiting} 個在排隊</span>` : "";
  const exception = auto && approval.exception;
  const outside = approval.outside ? `<span class="remote-chip local-approval-outside">${OUTSIDE_PROJECT_FOLDER_LABEL}</span>` : "";
  return `<section class="tile local-approval${exception ? " is-exception" : ""}" role="group" aria-label="Local Tool 確認" data-local-approval data-approval-key="${escapeHtml(approvalKey(approval, auto))}">`
    + (exception ? `<p class="local-approval-exception">${BOLT}自動允許期間仍要確認：<b>${escapeHtml(exception)}</b></p>` : "")
    + `<div class="local-approval-head"><p class="local-approval-title">Agent 想要：<strong>${escapeHtml(approval.title)}</strong></p><code>${escapeHtml(approval.tool)}</code>${outside}${waiting}</div>`
    + `<p class="hint">電腦：${escapeHtml(approval.device)}　資料夾：${escapeHtml(approval.folder)}</p>`
    + approvalBodyHtml(approval)
    + `<div class="local-approval-timer"><span data-approval-bar style="width: ${approvalBarWidth(approval)}"></span></div>`
    + `<form class="local-approval-actions" method="post" action="/local-tool-approval"><input type="hidden" name="id" value="${escapeHtml(approval.id)}">`
    + `<span class="hint"><span data-approval-seconds>${approval.secondsLeft}</span> 秒後自動拒絕</span>`
    + `<button type="submit" name="decision" value="deny" class="local-approval-deny">拒絕</button><button type="submit" name="decision" value="approve" class="local-approval-approve">允許一次</button>${auto ? "" : autoApprovalMenu()}</form></section>`;
}

/** One line about Local Tool Access for the student: the relay's message, or the connection state. */
export function localToolsStateText(local: NonNullable<ClassroomAppView["localTools"]>): string {
  if (local.message) return local.message;
  if (local.state === "connected") return "已連上，Agent 可以使用這台電腦。";
  if (local.state === "connecting") return "正在連線…";
  if (local.state === "retrying") return `連線中斷，${Math.max(1, Math.round((local.retryInMs ?? 1000) / 1000))} 秒後重新連線。`;
  return "已關閉，Agent 不能使用這台電腦。";
}

const LOCAL_TOOL_ACCESS = "允許 Agent 使用這台電腦";

// How to sign in on the Remote Agent's MCP Authorization Page: the same way as in VansPod (ADR 0013, ADR 0015).
function remoteSignInHint(local: LocalToolAccessView): string {
  if (local.loginMethod === "google") return "在 Agent 的 MCP 授權頁，請選 Google，用同一個帳號登入。";
  if (local.loginMethod === "nickname" && local.displayName) return `在 Agent 的 MCP 授權頁，請選暱稱，輸入 <b>${escapeHtml(local.displayName)}</b>（大小寫要一樣）。`;
  return "";
}

// The status bar of the 遠端 Agent page: the connection, the names to match, and the
// 允許 Agent 使用這台電腦 switch (Local Tool Access, ADR 0013). `key` changes only when the bar changes.
function remoteStatus(view: ClassroomAppView): { key: string; html: string } {
  const local = view.localTools;
  if (!local) return { key: "", html: `<section class="tile remote-status" data-remote-status data-status-key=""><p class="hint">這個 VansPod 不能讓 Agent 使用這台電腦。</p></section>` };
  const chip = (label: string, value: string) => `<span class="remote-chip">${label} <b>${escapeHtml(value)}</b></span>`;
  const identity = local.displayName ? chip(local.loginMethod === "google" ? "Google" : "暱稱", local.displayName) : "";
  const chips = chip("電腦", local.device) + identity + chip("資料夾", view.projectFolder ?? "還沒選");
  const lit = local.on && local.state === "connected";
  const guidance = !view.connected
    ? `<p class="remote-setup">請先到「教室設定」按「連線」，才能讓 Agent 使用這台電腦。</p>`
    : local.on ? ""
    : `<p class="remote-setup">${remoteSignInHint(local)}這台電腦會顯示為 <b>${escapeHtml(local.device)}</b>。每次啟動 VansPod，這個開關都會關閉。</p>`;
  const auto = local.autoApproval;
  const main = `<div class="remote-status-main"><span class="remote-dot${lit ? " on" : ""}${auto ? " auto" : ""}"></span><div><strong role="status">${escapeHtml(localToolsStateText(local))}</strong><div class="remote-chips">${chips}</div></div></div>`;
  const toggle = `<form class="remote-switch-row" method="post" action="/local-tools"><span>${LOCAL_TOOL_ACCESS}</span><button type="submit" name="on" value="${local.on ? "0" : "1"}" role="switch" aria-checked="${local.on}" aria-label="${LOCAL_TOOL_ACCESS}" class="remote-switch" data-local-tools-switch></button></form>`;
  // The key leaves out the time left, which the page counts down by itself.
  const autoLine = (time: string) => auto
    ? `<div class="remote-auto-line">${BOLT}<b>自動允許中</b>${time}<span class="hint">Agent 的動作不會再問你。碰到機密檔案，或刪除專案資料夾以外的檔案，仍然會問。</span>`
      + `<form method="post" action="/auto-approval-stop"><button type="submit" class="remote-auto-stop">停止自動允許</button></form></div>`
    : "";
  const time = !auto ? "" : auto.endsAt === undefined
    ? `<span class="remote-auto-time">${escapeHtml(auto.label)}</span>`
    : `<span class="remote-auto-time" data-auto-ends-at="${auto.endsAt}">剩 ${timeLeftText(auto.secondsLeft ?? 0)}</span>`;
  const key = statusKey(`${main}${toggle}${autoLine(auto?.endsAt === undefined ? "" : String(auto.endsAt))}${guidance}`);
  const body = `${main}${toggle}${autoLine(time)}${guidance}`;
  return { key, html: `<section class="tile remote-status${auto ? " is-auto" : ""}" data-remote-status data-status-key="${escapeHtml(key)}">${body}</section>` };
}

/** The time left of Auto Approval, for example "9:41". */
function timeLeftText(seconds: number): string {
  const whole = Math.max(0, Math.ceil(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

// A short key of the status bar, so that the poll redraws it only when it changes.
function statusKey(html: string): string {
  let hash = 0;
  for (let i = 0; i < html.length; i++) hash = (hash * 31 + html.charCodeAt(i)) | 0;
  return `${html.length}:${(hash >>> 0).toString(36)}`;
}

/** The 遠端 Agent page body that the poll and the page actions redraw: status bar, approval card, Remote Agent Log. */
function remoteAgentBody(view: ClassroomAppView): string {
  const log = view.localTools?.log;
  return `${remoteStatus(view).html}${approvalBlock(view.localTools?.approval, Boolean(view.localTools?.autoApproval))}${log ? remoteAgentLogBlock(log) : ""}`;
}

/** The answer of GET /remote-agent-log-entry?id=...: the details of one Remote Agent Log entry, or 404. */
export function remoteAgentLogEntryResponse(view: ClassroomAppView, id: string) {
  return logEntryResponse(view.localTools?.log, id);
}

function adapterForms(view: ClassroomAppView): string {
  const selected = view.adapters ?? { codex: "responses", claude: "responses" };
  const forms = (["codex", "claude", "vscode"] as const).map(client => {
    const choices = client === "claude" ? ["responses", "chat", "messages"] : ["responses", "chat"];
    const selectedAdapter = client === "vscode" ? view.clientRoutes?.vsCodeChat.adapter ?? "responses" : selected[client];
    const options = choices.map(id => `<option value="${id}"${selectedAdapter === id ? " selected" : ""}>${id === "responses" ? "Responses" : id === "chat" ? "Chat" : "Messages"}</option>`).join("");
    const route = clientRoute(view, client);
    const mode = client === "vscode" ? route?.mode ?? "native" : view.clientModes?.[client] ?? view.mode;
    const { health, className, status } = clientLight(view, client);
    const routeHealthy = health === "green" || health === "yellow";
    const available = view.connected && (view.allowedModels?.length ?? (view.modelId ? 1 : 0)) > 0;
    const adapterDisabled = view.commandRunning || !routeHealthy;
    return `<div class="model-client"><div class="client-head"><span class="adapter-label"><span class="${className}" tabindex="0" title="${status}" aria-label="${status}" data-client-light="${client}"></span>${clientIcons[client]}<span>${clientLabel(client)}</span></span><form class="modes client-modes" method="post" action="/switch"><input type="hidden" name="client" value="${client}"><button type="submit" name="mode" value="native" aria-pressed="${mode === "native"}" class="${mode === "native" ? "on" : ""}"${locked(view)}>個人</button><button type="submit" name="mode" value="classroom" aria-pressed="${mode === "classroom"}" class="${mode === "classroom" ? "on" : ""}"${!available || !routeHealthy || view.commandRunning ? " disabled" : ""}>課堂</button></form></div><form class="adapter-row" method="post" action="/adapter"><input type="hidden" name="client" value="${client}"><span class="adapter-select"><select name="adapter" aria-label="${clientLabel(client)} API 協定"${adapterDisabled ? " disabled" : ""}>${options}</select><svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m7 10 5 5 5-5"/></svg></span></form><span class="client-flow" data-client-flow="${client}" aria-hidden="true"></span></div>`;
  }).join("");
  return forms +
    (view.adapterNotice ? `<p class="hint">${escapeHtml(view.adapterNotice)}</p>` : "");
}

/** Environment Tool Readiness 與按下「確認安裝」後對該工具做的事。 */
const READINESS_MARK: Record<EnvironmentReadiness | "checking", string> = {
  ready: "<em>已就緒</em>",
  needsRepair: `<em class="needs-repair">需要修復</em><span class="tool-action">修復</span>`,
  missing: `<em>未安裝</em><span class="tool-action">安裝</span>`,
  checking: `<em class="checking">檢查中</em>`,
};

/** 第一次檢查還沒有結果的工具不算缺，整張卡顯示「檢查中」。 */
function environmentChecking(view: ClassroomAppView): boolean {
  return view.tools.some((tool) => tool.readiness === "checking");
}

const STAGE_TEXT: Record<EnvironmentInstallStage, string> = {
  waiting: "等待中",
  preparing: "準備中",
  downloading: "下載中",
  installing: "安裝中",
  verifying: "驗證中",
  done: "完成",
  failed: "失敗",
};

function megabytes(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1);
}

/** 下載百分比（0 到 100，無條件捨去）。 */
function downloadPercent(downloaded: number, total: number): number {
  return Math.min(100, Math.floor((downloaded / total) * 100));
}

/** 「winget」列在畫面與 /environment-status 裡的 id（不是工具）。 */
export const WINGET_ROW_ID = "winget";

/** 一個工具在 Environment Install 中的階段文字；下載中附已下載量，知道總量時再附總量與百分比。 */
export function environmentStageText(progress: EnvironmentInstallProgress): string {
  const text = STAGE_TEXT[progress.stage];
  if (progress.stage !== "downloading" || progress.downloaded === undefined) return text;
  if (!progress.total) return `${text} ${megabytes(progress.downloaded)} MB`;
  return `${text} ${megabytes(progress.downloaded)} / ${megabytes(progress.total)} MB（${downloadPercent(progress.downloaded, progress.total)}%）`;
}

/** 「winget」列的階段文字：下載中附百分比（兩個檔案各自計算，附第幾個），失敗附原因與改用官方下載。 */
export function wingetStageText(report: EnvironmentPreparationReport): string {
  if (report.stage === "installing") return "安裝中";
  if (report.stage === "done") return "完成";
  if (report.stage === "failed") return `失敗：${report.reason ?? "未知原因"}，改從官方網站下載`;
  const part = report.partCount && report.partCount > 1 ? `（${report.partIndex}/${report.partCount}）` : "";
  if (!report.total) return `下載中${part}`;
  return `下載中${part} ${downloadPercent(report.downloaded ?? 0, report.total)}%`;
}

/** 背景安裝或第一次檢查還沒結束時，頁面要輪詢，結束後重新整理顯示結果。 */
function environmentPolling(view: ClassroomAppView): boolean {
  return view.environmentInstalling || environmentChecking(view);
}

/** GET /environment-status：背景 Environment Install 或第一次檢查是否還在跑，以及這次安裝裡每個工具的階段文字。 */
export function environmentStatus(view: ClassroomAppView): { running: boolean; tools: Array<{ id: string; stage: string }> } {
  return {
    running: environmentPolling(view),
    tools: [
      ...(view.winget ? [{ id: WINGET_ROW_ID, stage: wingetStageText(view.winget) }] : []),
      ...view.tools.flatMap((tool) => (tool.progress ? [{ id: tool.id, stage: environmentStageText(tool.progress) }] : [])),
    ],
  };
}

function environmentInner(view: ClassroomAppView): string {
  const off = locked(view);
  // 開發工具與 Project Folder 無關：沒選資料夾也能安裝。
  const confirmOff = view.commandRunning ? " disabled" : "";
  const tools = view.tools
    .map((tool) => {
      const checked = tool.selected ? " checked" : "";
      const title = tool.reason ? ` title="${escapeHtml(tool.reason)}"` : "";
      // 安裝中的工具顯示階段；頁面輪詢 /environment-status 更新這段文字。
      const mark = view.environmentInstalling && tool.progress
        ? `<span class="tool-stage" data-environment-stage="${escapeHtml(tool.id)}">${escapeHtml(environmentStageText(tool.progress))}</span>`
        : READINESS_MARK[tool.readiness];
      return `<label class="tool"><input type="checkbox" name="tool" value="${escapeHtml(tool.id)}"${checked}${off}> ${environmentIcons[tool.id]}<span${title}>${escapeHtml(tool.label)}</span> ${mark}</label>`;
    })
    .join("");
  // winget 列不是工具：沒有勾選框，也不在 view.tools 裡。
  const wingetRow = view.environmentInstalling && view.winget
    ? `<div class="tool"><span>winget</span> <span class="tool-stage" data-environment-stage="${WINGET_ROW_ID}">${escapeHtml(wingetStageText(view.winget))}</span></div>`
    : "";
  const polling = environmentPolling(view) ? " data-environment-progress" : "";
  const note = view.environmentNotice
    ? `<p class="hint">${escapeHtml(view.environmentNotice)}</p>`
    : "";
  // 紀錄資料夾的路徑不放進頁面；伺服器開啟 ClassroomApp 記得的最近一次。
  const openLog = view.environmentLogFolder && !view.commandRunning
    ? `<form method="post" action="/environment-log"><button type="submit" class="quiet">開啟紀錄資料夾</button></form>`
    : "";
  // 有 Project Folder 時伺服器以該資料夾開啟 VS Code。
  const openVsCode = view.tools.some((tool) => tool.id === "vscode" && tool.readiness === "ready")
    ? `<form method="post" action="/open-vscode"><button type="submit" class="quiet">開啟 VS Code</button></form>`
    : "";
  return `<form method="post" action="/environment-check">
      <button type="submit" class="quiet"${off}>重新檢查</button>
    </form>
    <form class="stack" method="post" action="/environment"${polling}>
      <div class="tools">${wingetRow}${tools}</div>
      <button type="submit" class="go"${confirmOff}${view.commandRunning ? " hidden" : ""}>確認安裝</button>
    </form>
    ${note}${openVsCode}${openLog}${abortInstallForm(view)}`;
}

/** Abort Install 入口；僅在安裝執行中顯示，送出前由 installProgressScript 確認。 */
function abortInstallForm(view: ClassroomAppView): string {
  return `<form method="post" action="/abort-install" data-abort-install${view.commandRunning ? "" : " hidden"}><button type="submit" class="quiet">停止安裝</button></form>`;
}

function catalogInner(view: ClassroomAppView): string {
  if (!view.catalog && !view.catalogError) {
    return `<p class="empty">這台電腦還沒有課程清單。</p>`;
  }
  const error = view.catalogError
    ? `<p class="error">${escapeHtml(view.catalogError)}</p>`
    : "";
  const note = view.catalog?.localNote
    ? `<p class="hint">${escapeHtml(view.catalog.localNote)}</p>`
    : "";
  return `${note}${error}`;
}

function commandInner(view: ClassroomAppView): string {
  const hasOutput = view.commandOutput !== undefined;
  if (!view.pendingCommand && !hasOutput) {
    return `<p class="empty">沒有待確認的指令。</p>`;
  }
  const command = view.pendingCommand
    ? `<pre class="pending">${escapeHtml(view.pendingCommand)}</pre>`
    : "";
  // 執行中保留「確認執行」的空間，讓「停止安裝」落在「取消」的位置，避免連點誤觸。
  const running = view.commandRunning;
  const choices = view.pendingCommand
    ? `<div class="choices">
          <form method="post" action="/confirm"${running ? " data-reserved" : ""}><button type="submit" class="go"${running ? " disabled" : ""}>確認執行</button></form>
          <form method="post" action="/cancel"${running ? " hidden" : ""}><button type="submit" class="quiet">取消</button></form>
          ${abortInstallForm(view)}
        </div>`
    : "";
  const output = hasOutput
    ? `<h3>指令輸出</h3><pre>${escapeHtml(view.commandOutput ?? "")}</pre>`
    : "";
  return `${command}${choices}${output}`;
}

function snippetInner(snippet: LessonSnippet): string {
  const hint = snippet.pasteHint
    ? `<p class="hint">${escapeHtml(snippet.pasteHint)}</p>`
    : "";
  return `<h3>${escapeHtml(snippet.title)}</h3>
    ${hint}
    <pre>${escapeHtml(snippet.body)}</pre>`;
}

function catalogTable(view: ClassroomAppView): string {
  const head = catalogInner(view);
  const rows = (view.catalog?.actions ?? [])
    .map((action: InstallAction) => {
      const off = view.commandRunning ? " disabled" : "";
      const description = action.description
        ? `<p class="hint">${escapeHtml(action.description)}</p>`
        : "";
      return `<tr>
        <td>${escapeHtml(actionKindLabel(action.kind))}</td>
        <td><strong>${escapeHtml(action.title)}</strong>${description}<code>${escapeHtml(action.command)}</code></td>
        <td><form method="post" action="/prepare">
          <input type="hidden" name="action_id" value="${escapeHtml(action.id)}">
          <button type="submit"${off}>查看完整指令</button>
        </form></td>
      </tr>`;
    })
    .join("");
  const table = rows
    ? `<table><thead><tr><th>種類</th><th>項目</th><th></th></tr></thead><tbody>${rows}</tbody></table>`
    : "";
  const snippets = (view.catalog?.snippets ?? [])
    .map((snippet) => `<article class="line">${snippetInner(snippet)}</article>`)
    .join("");
  const snippetBlock = snippets ? `<h3>本課片段</h3>${snippets}` : "";
  return `${head}${table}${snippetBlock}`;
}

function tile(title: string, body: string, wide = false): string {
  return `<section class="tile${wide ? " wide" : ""}"><h2>${title}</h2>${body}</section>`;
}

const CSS = `
  :root {
    color-scheme: light;
    --bg: #f2f2f7;
    --tile: #fff;
    --text: #1d1d1f;
    --muted: #6e6e73;
    --accent: #009999;
    --on-accent: #fff;
    --quiet: #009999;
    --stop: #ff3b30;
    --input: #f2f2f7;
    --modes: rgba(120, 120, 128, 0.16);
    --modes-on: #fff;
    --modes-on-text: #1d1d1f;
    --bar: rgba(242, 242, 247, 0.72);
    --line: rgba(60, 60, 67, 0.12);
    --title-a: #007070;
    --title-b: #009999;
    --title-c: #f8c000;
  }
  [data-appearance="light"] {
    color-scheme: light;
    --bg: #f2f2f7;
    --tile: #fff;
    --text: #1d1d1f;
    --muted: #6e6e73;
    --accent: #009999;
    --on-accent: #fff;
    --quiet: #009999;
    --stop: #ff3b30;
    --input: #f2f2f7;
    --modes: rgba(120, 120, 128, 0.16);
    --modes-on: #fff;
    --modes-on-text: #1d1d1f;
    --bar: rgba(242, 242, 247, 0.72);
    --line: rgba(60, 60, 67, 0.12);
    --title-a: #007070;
    --title-b: #009999;
    --title-c: #f8c000;
  }
  [data-appearance="dark"] {
    color-scheme: dark;
    --bg: #0c0c0e;
    --tile: #1c1c1e;
    --text: #f5f5f7;
    --muted: #98989d;
    --accent: #f8c000;
    --on-accent: #1c1c1e;
    --quiet: #f8c000;
    --stop: #ff453a;
    --input: #2c2c2e;
    --modes: #2c2c2e;
    --modes-on: #3a3a3c;
    --modes-on-text: #f8c000;
    --bar: rgba(28, 28, 30, 0.72);
    --line: rgba(255, 255, 255, 0.08);
    --title-a: #9cf6ee;
    --title-b: #2ec4b6;
    --title-c: #f8c000;
  }
  @media (prefers-color-scheme: dark) {
    :root:not([data-appearance="light"]) {
      color-scheme: dark;
      --bg: #0c0c0e;
      --tile: #1c1c1e;
      --text: #f5f5f7;
      --muted: #98989d;
      --accent: #f8c000;
      --on-accent: #1c1c1e;
      --quiet: #f8c000;
      --stop: #ff453a;
      --input: #2c2c2e;
      --modes: #2c2c2e;
      --modes-on: #3a3a3c;
      --modes-on-text: #f8c000;
      --bar: rgba(28, 28, 30, 0.72);
      --line: rgba(255, 255, 255, 0.08);
      --title-a: #9cf6ee;
      --title-b: #2ec4b6;
      --title-c: #f8c000;
    }
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; min-height: 100%; }
  body {
    background: var(--bg);
    color: var(--text);
    font-family: system-ui, "Segoe UI", "Microsoft JhengHei", sans-serif;
    line-height: 1.45;
  }
  button, input { font: inherit; color: inherit; }
  button { cursor: pointer; }
  button:disabled { opacity: 0.45; cursor: not-allowed; }
  button:active { transform: scale(0.97); transition: transform 100ms ease-out; }
  pre, code { white-space: pre-wrap; overflow-wrap: anywhere; }
  h1, h2, h3, p { margin: 0; }
  .bar {
    position: sticky;
    top: 0;
    z-index: 2;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    padding: 0.75rem 1.1rem;
    background: var(--bar);
    backdrop-filter: blur(24px) saturate(160%);
    -webkit-backdrop-filter: blur(24px) saturate(160%);
    border-bottom: 1px solid var(--line);
  }
  .brand { display: flex; align-items: center; gap: 0.7rem; min-width: 0; }
  .logo-badge {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 2.75rem;
    height: 2.75rem;
    padding: 3px;
    border-radius: 8px;
    background: #eef5f5;
    box-shadow: 0 0 0 1px rgba(0, 112, 112, 0.18);
    overflow: hidden;
    flex-shrink: 0;
  }
  .logo-badge img { display: block; width: 100%; height: 100%; object-fit: contain; }
  .gradient-text {
    font-size: 1.35rem;
    font-weight: 700;
    letter-spacing: -0.02em;
    line-height: 1.15;
    background: linear-gradient(135deg, var(--title-a) 0%, var(--title-b) 46%, var(--title-c) 100%);
    -webkit-background-clip: text;
    background-clip: text;
    -webkit-text-fill-color: transparent;
    color: transparent;
  }
  [data-appearance-toggle] {
    width: 2.75rem;
    height: 2.75rem;
    flex: 0 0 auto;
    display: grid;
    place-items: center;
    padding: 0;
    border: 0;
    border-radius: 999px;
    background: var(--tile);
    color: var(--text);
  }
  [data-appearance-toggle] svg { width: 1.25rem; height: 1.25rem; }
  main { width: min(52rem, 100%); margin: 0 auto; padding: 0.4rem 1.1rem 2rem; }
  .display {
    font-size: clamp(2.4rem, 6vw, 3.4rem);
    font-weight: 700;
    line-height: 1.02;
    letter-spacing: -0.03em;
    margin: 1rem 0 0.35rem;
  }
  .detail, .notice { color: var(--text); }
  .hint, .empty, .kind, .mode-line { color: var(--muted); }
  .error, .restart { color: var(--stop); }
  .running { color: var(--accent); font-weight: 700; }
  .modules {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 0.75rem;
    margin-top: 1.2rem;
  }
  .tile {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 0.65rem;
    padding: 0.95rem 1rem 1rem;
    border-radius: 16px;
    background: var(--tile);
  }
  .tile.wide { grid-column: 1 / -1; }
  h2 {
    font-size: 0.78rem;
    font-weight: 600;
    letter-spacing: 0.04em;
    line-height: 1.3;
    color: var(--muted);
  }
  form.stack, .tools { display: flex; flex-direction: column; gap: 0.65rem; align-items: stretch; width: 100%; }
  label { display: flex; flex-direction: column; gap: 0.3rem; }
  .tool { flex-direction: row; align-items: center; gap: 0.55rem; width: 100%; }
  .tool span { min-width: 0; }
  .tool svg { width: 20px; height: 20px; flex-shrink: 0; color: var(--text); }
  .tool em { margin-left: auto; font-style: normal; color: var(--muted); font-size: 0.85rem; white-space: nowrap; }
  .tool input[type="checkbox"] {
    width: 1.15rem;
    min-width: 1.15rem;
    height: 1.15rem;
    min-height: 1.15rem;
    flex: 0 0 auto;
    margin: 0;
  }
  input:not([type="checkbox"]) {
    width: 100%;
    min-height: 2.75rem;
    border: 0;
    border-radius: 10px;
    background: var(--input);
    color: var(--text);
    padding: 0 0.8rem;
  }
  button {
    min-height: 2.75rem;
    border: 0;
    border-radius: 10px;
    background: var(--accent);
    color: var(--on-accent);
    font-weight: 700;
    padding: 0 1rem;
    align-self: flex-start;
  }
  button.quiet { background: transparent; color: var(--quiet); padding: 0; }
  button.stop { background: transparent; color: var(--stop); }
  .modes {
    display: flex;
    gap: 2px;
    padding: 2px;
    border-radius: 9px;
    background: var(--modes);
  }
  .modes button { flex: 1; background: transparent; color: var(--text); }
  .modes button.on { background: var(--modes-on); color: var(--modes-on-text); }
  table { width: 100%; border-collapse: collapse; }
  th, td { text-align: left; vertical-align: top; padding: 0.5rem 0.4rem 0.5rem 0; }
  th { font-size: 0.75rem; font-weight: 600; color: var(--muted); }
  code, pre { color: var(--text); font-family: Consolas, "Cascadia Mono", monospace; font-size: 0.86rem; }
  .line { display: flex; flex-direction: column; gap: 0.35rem; padding-top: 0.65rem; }
  .choices { display: flex; gap: 0.75rem; align-items: center; }
  :focus-visible { outline: 3px solid var(--accent); outline-offset: 3px; }
  @media (max-width: 40rem) {
    .modules { grid-template-columns: 1fr; }
    .tile.wide { grid-column: auto; }
  }
  @media (prefers-reduced-motion: reduce) {
    button:active { transform: none; transition: none; }
  }
  @media (prefers-reduced-transparency: reduce) {
    .bar { background: var(--bg); backdrop-filter: none; -webkit-backdrop-filter: none; }
  }
`;

function appearanceScript(): string {
  return `
    ${resolveAppearance.toString()}
    var appearanceKey = "classroom-appearance";
    var moon = ${JSON.stringify(MOON)};
    var sun = ${JSON.stringify(SUN)};
    function readAppearance() {
      try { return localStorage.getItem(appearanceKey); } catch (error) { return null; }
    }
    function systemDark() {
      return window.matchMedia("(prefers-color-scheme: dark)").matches;
    }
    function paintAppearance() {
      var appearance = resolveAppearance(readAppearance(), systemDark());
      document.documentElement.dataset.appearance = appearance;
      var button = document.querySelector("[data-appearance-toggle]");
      if (!button) return;
      var next = appearance === "dark" ? "light" : "dark";
      button.setAttribute("aria-label", next === "dark" ? "切換到深色" : "切換到淺色");
      button.innerHTML = next === "dark" ? moon : sun;
    }
    paintAppearance();
    document.addEventListener("DOMContentLoaded", paintAppearance);
    window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", function () {
      var stored = readAppearance();
      if (stored === "light" || stored === "dark") return;
      paintAppearance();
    });
    document.addEventListener("click", function (event) {
      var target = event.target;
      if (!target || !target.closest) return;
      var button = target.closest("[data-appearance-toggle]");
      if (!button) return;
      var current = document.documentElement.dataset.appearance === "dark" ? "dark" : "light";
      var next = current === "dark" ? "light" : "dark";
      try { localStorage.setItem(appearanceKey, next); } catch (error) {}
      paintAppearance();
    });
    window.addEventListener("pagehide", function () {
      navigator.sendBeacon("/close");
    });
  `;
}

type PageId = "settings" | "inspector" | "remote-agent";

const SIDE_PAGES: { id: PageId; href: string; label: string; icon: string }[] = [
  {
    id: "settings",
    href: "/",
    label: "教室設定",
    icon: `<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m9.5 3-.6 2.3-2 .9-2.1-.6-2.5 4.3 1.5 1.7v2.3l-1.5 1.7 2.5 4.3 2.1-.6 2 .9.6 2.3h5l.6-2.3 2-.9 2.1.6 2.5-4.3-1.5-1.7v-2.3l1.5-1.7-2.5-4.3-2.1.6-2-.9L14.5 3z"/><circle cx="12" cy="12" r="3"/></svg>`,
  },
  {
    id: "inspector",
    href: "/prompt-inspector",
    label: "Prompt 觀察室",
    icon: `<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.4-4.4M8 9.5h6M8 12.5h4"/></svg>`,
  },
  {
    id: "remote-agent",
    href: "/remote-agent",
    label: "遠端 Agent",
    icon: `<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="13" rx="2"/><path d="m7 9 2.5 2L7 13M12 13h4M8 21h8M12 17v4"/></svg>`,
  },
];

const BRAND = `<div class="brand"><div class="logo-badge"><img src="/brand-logo.png" alt=""></div><h1 class="brand-title">${PRODUCT}</h1><span class="ver">${VERSION}</span></div>`;

/** 兩頁共用的側欄：行動版頂列、抽屜遮罩、選單與外觀切換。 */
function sideMenu(current: PageId): string {
  const items = SIDE_PAGES.map((page) =>
    `<a class="side-item" href="${page.href}"${page.id === current ? ' aria-current="page"' : ""}>${page.icon}<span>${page.label}</span></a>`,
  ).join("");
  return `<div class="mobile-top"><button type="button" class="menu-toggle" aria-label="開啟選單" aria-expanded="false" aria-controls="side-menu"><svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 7h16M4 12h16M4 17h16"/></svg></button>${BRAND}</div><button type="button" class="drawer-scrim" aria-label="關閉選單"></button><header class="bar" id="side-menu">${BRAND}<nav aria-label="選單">${items}</nav><div class="side-foot"><button type="button" data-appearance-toggle aria-label="切換外觀"></button>${UPDATE_BUTTON}${powerMenu(VERSION)}</div></header>`;
}

/** 兩頁共用的頁殼版面：側欄、行動版抽屜。 */
const SHELL_LAYOUT_STYLES = `
    .tile { border: 1px solid light-dark(#e6e6e6, #3d3d3d); }
    body { display: grid; grid-template-columns: 232px minmax(0, 1fr); min-height: 100dvh; }
    .bar { position: sticky; top: 0; align-self: start; height: 100dvh; display: flex; flex-direction: column; align-items: stretch; justify-content: flex-start; gap: 4px; padding: 18px 14px; border-bottom: 0; border-right: 1px solid var(--line); }
    .bar .brand { padding: 6px 8px 14px; }
    .bar .logo-badge { width: 28px; height: 28px; }
    .bar .brand-title, .mobile-top .brand-title { margin: 0; font-size: 16px; font-weight: 600; letter-spacing: 0; line-height: 26px; color: light-dark(#0d0d0d, #ececec); background: none; -webkit-text-fill-color: currentColor; white-space: nowrap; }
    .brand .ver { align-self: center; flex: 0 0 auto; font-family: Consolas, "Cascadia Mono", monospace; font-size: 10px; line-height: 1.2; color: var(--muted); background: light-dark(#f4f4f4, #303030); border: 1px solid light-dark(#e6e6e6, #3d3d3d); padding: 2px 6px; border-radius: 999px; white-space: nowrap; }
    .bar nav { display: flex; flex-direction: column; gap: 2px; }
    .side-item { display: flex; align-items: center; gap: 8px; align-self: stretch; justify-content: flex-start; min-height: 36px; padding: 8px 10px; border-radius: 8px; background: transparent; color: var(--text); font-size: 13px; font-weight: 500; text-align: left; text-decoration: none; }
    .side-item:hover { background: light-dark(rgba(13, 13, 13, 0.04), rgba(255, 255, 255, 0.05)); }
    .side-item[aria-current="page"] { background: light-dark(rgba(13, 13, 13, 0.06), rgba(255, 255, 255, 0.09)); font-weight: 600; }
    .side-item:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
    .side-item svg { width: 18px; height: 18px; flex-shrink: 0; }
    ${VERSION_UPDATE_STYLES}
    ${POWER_MENU_STYLES}
    .mobile-top, .drawer-scrim, .menu-toggle { display: none; }
    main { justify-self: center; width: min(52rem, 100%); }
    @media (max-width: 760px) {
      body { display: block; }
      .mobile-top { display: flex; position: sticky; top: 0; z-index: 20; align-items: center; gap: 4px; padding: 4px 10px; border-bottom: 1px solid var(--line); background: var(--bar); backdrop-filter: blur(24px) saturate(160%); }
      .mobile-top .brand { flex: 1; min-width: 0; padding: 4px; }
      .mobile-top .logo-badge { width: 32px; height: 32px; }
      .mobile-top .brand-title { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
      .menu-toggle { display: grid; place-items: center; width: 44px; height: 44px; min-height: 44px; padding: 0; border: 0; border-radius: 8px; background: transparent; color: var(--text); }
      .menu-toggle svg { width: 20px; height: 20px; }
      .bar { position: fixed; top: 0; left: 0; bottom: 0; z-index: 40; width: min(280px, 84vw); height: 100dvh; transform: translateX(-100%); visibility: hidden; border-right: 1px solid var(--line); background: light-dark(rgba(242, 242, 247, 0.97), rgba(12, 12, 14, 0.96)); }
      .bar.open { transform: translateX(0); visibility: visible; }
      .bar .brand { display: none; }
      .drawer-scrim.show { display: block; position: fixed; inset: 0; z-index: 30; border: 0; padding: 0; background: light-dark(rgba(20, 20, 20, 0.32), rgba(0, 0, 0, 0.52)); }
      main { width: min(52rem, 100%); margin: 0 auto; }
    }
    .tile-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
    [data-appearance="dark"] { --bg: #212121; }
    @media (prefers-color-scheme: dark) {
      :root:not([data-appearance="light"]) { --bg: #212121; }
    }`;

/** 兩頁共用的頁首與按鈕樣式。 */
const SHELL_CONTROL_STYLES = `
    .page-head { margin: 0.75rem 0 0.15rem; }
    .page-head h2 { font-size: 20px; font-weight: 600; color: var(--text); letter-spacing: 0; }
    .page-head p { margin-top: 4px; color: var(--muted); font-size: 14px; font-weight: 400; }
    main button { min-height: 34px; padding: 8px 16px; border-radius: 999px; border: 1px solid transparent; background: var(--accent); color: var(--on-accent); font-size: 13px; font-weight: 500; }
    main button.quiet { background: light-dark(#ffffff, #212121); color: light-dark(#0d0d0d, #ececec); border-color: light-dark(#e6e6e6, #3d3d3d); padding: 8px 16px; }`;

function documentHead(): string {
  return `<!DOCTYPE html>
<html lang="zh-Hant">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${PRODUCT}</title>
  <link rel="icon" href="/favicon.ico" sizes="any">
  <style>${CSS}</style>
  <script>${appearanceScript()}</script>
</head>`;
}

function basePage(view: ClassroomAppView): string {
  return `${documentHead()}
<body>
  <header class="bar">
    <div class="brand">
      <div class="logo-badge"><img src="/brand-logo.png" alt=""></div>
      <h1 class="gradient-text">${PRODUCT}</h1>
    </div>
    <button type="button" data-appearance-toggle aria-label="切換外觀"></button>
  </header>
  <main>
    <div hidden data-connection-key="${escapeHtml(connectionKey(view))}"></div>
    <p class="display">${escapeHtml(statusWord(view))}</p>
    ${notices(view)}
    <div class="modules">
      ${tile("連線", connectInner(view))}
      ${tile("資料夾", folderInner(view))}
      ${tile("模型", modelInner(view))}
      ${tile("環境", environmentInner(view))}
      ${tile("指令", commandInner(view), true)}
      ${tile("課程", catalogTable(view), true)}
    </div>
  </main>
</body>
</html>`;
}

function installActionCards(view: ClassroomAppView): string {
  const off = view.commandRunning || !view.projectFolder ? " disabled" : "";
  return (view.catalog?.actions ?? [])
    .map((action, index) => {
      const number = index + 1;
      const description = action.description
        ? `<p class="hint">${escapeHtml(action.description)}</p>`
        : "";
      const installed = view.installedActionIds?.includes(action.id) ?? false;
      return `<article class="install-card${installed ? " installed" : ""}"><span class="install-number" aria-hidden="true">${number}</span><div class="install-main"><div class="install-line"><strong><span class="visually-hidden">安裝 ${number}：</span>${escapeHtml(action.title)}</strong><span data-kind="${escapeHtml(action.kind)}" class="kind-tag">${escapeHtml(actionKindLabel(action.kind))}</span></div>${description}</div><form method="post" action="/prepare"><input type="hidden" name="action_id" value="${escapeHtml(action.id)}"><button type="submit"${installed ? ' class="quiet"' : ""}${off}>${installed ? "重新安裝" : "安裝"}</button></form></article>`;
    })
    .join("");
}

function presentCommand(body: string, view: ClassroomAppView): { inline: string; dialog: string } {
  let inline = body;
  const pending = inline.match(/<pre class="pending">[\s\S]*?<\/pre>/);
  const choices = inline.match(/<div class="choices">[\s\S]*?<\/div>/);
  let dialog = "";
  if (pending) {
    dialog = `<div class="confirm-dialog" role="dialog" aria-modal="true" aria-labelledby="confirm-title"><div class="confirm-panel"><h2 id="confirm-title">確認安裝</h2>${pending[0]}<p data-install-status role="status" aria-live="polite"></p><pre data-install-output aria-label="安裝輸出" hidden></pre>${choices?.[0] ?? ""}<button type="button" data-install-dismiss hidden>確認</button></div></div>`;
    inline = inline.replace(pending[0], "");
    if (choices) inline = inline.replace(choices[0], "");
  }
  inline = inline.replace(
    /<h3>指令輸出<\/h3>(<pre>[\s\S]*?<\/pre>)/,
    "",
  );
  return { inline, dialog };
}

function projectFolderRow(view: ClassroomAppView): string {
  return `<div class="project-folder-row"><div class="project-folder-info"><span class="hint">專案資料夾</span><p class="folder-path"${view.projectFolder ? ` title="${escapeHtml(view.projectFolder)}"` : ""}>${escapeHtml(view.projectFolder || "尚未選擇安裝位置")}</p></div><form method="post" action="/pick-folder"><button type="submit" class="quiet"${locked(view)}>${view.projectFolder ? "變更" : "選擇專案資料夾"}</button></form>${view.folderError ? `<p class="error" role="alert">${escapeHtml(view.folderError)}</p>` : ""}${view.installNotice ? `<p class="hint" role="status">${escapeHtml(view.installNotice)}</p>` : ""}</div>`;
}

function splitCourseCards(html: string, view: ClassroomAppView): string {
  const commandMatch = html.match(
    /<section class="tile wide"><h2>指令<\/h2>([\s\S]*?)<\/section>/,
  );
  const courseMatch = html.match(
    /<section class="tile wide"><h2>課程<\/h2>([\s\S]*?)<\/section>/,
  );
  if (!commandMatch || !courseMatch) return html;
  const commandBody = commandMatch[1].includes("沒有待確認的指令。")
    ? ""
    : commandMatch[1];
  const presented = presentCommand(commandBody, view);
  const snippetHeading = "<h3>本課片段</h3>";
  const snippetAt = courseMatch[1].indexOf(snippetHeading);
  const courseBody =
    snippetAt === -1 ? courseMatch[1] : courseMatch[1].slice(0, snippetAt);
  const copied = new Set(view.copiedSnippetIds ?? []);
  const snippetBody = (view.catalog?.snippets ?? []).map((snippet, index) => {
    const number = index + 1;
    const title = escapeHtml(snippet.title);
    const done = copied.has(snippet.id);
    const hint = snippet.pasteHint
      ? `<span class="snippet-hint">${escapeHtml(snippet.pasteHint)}</span>`
      : "";
    return `<article class="snippet-card${done ? " copied" : ""}"><span class="snippet-number" aria-hidden="true">${number}</span><div class="snippet-main"><div class="snippet-line"><strong><span class="visually-hidden">片段 ${number}：</span>${title}</strong>${hint}</div><details class="snippet-peek"><summary>查看內容</summary><pre class="snippet-code">${escapeHtml(snippet.body)}</pre></details></div><button type="button"${done ? ' class="quiet"' : ""} data-copy-snippet="${escapeHtml(snippet.id)}" aria-label="${done ? "再複製一次" : "複製"}「${title}」">${COPY_ICON}<span>${done ? "✓ 已複製" : "複製"}</span></button><span class="visually-hidden" data-snippet-copy-status role="status" aria-live="polite"></span></article>`;
  }).join("") || `<p class="empty">這堂課沒有片段。</p>`;
  const chevron = `<svg class="course-chevron" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2"><path d="m9 6 6 6-6 6"/></svg>`;
  const install = `<section class="tile wide"><details class="course-section" data-course-section="install" open><summary class="tile-head"><h2>課程安裝</h2>${chevron}</summary><div class="course-content">${courseBody}${presented.inline}</div></details></section>${presented.dialog}`;
  const snippets = `<section class="tile wide"><details class="course-section" data-course-section="snippets" open><summary class="tile-head"><h2>課程片段</h2>${chevron}</summary><div class="course-content">${snippetBody}</div></details></section>`;
  return html.replace(commandMatch[0], install).replace(courseMatch[0], snippets);
}

function drawerScript(): string {
  return `
    document.addEventListener("click", function (event) {
      var target = event.target;
      if (!target || !target.closest) return;
      var bar = document.getElementById("side-menu");
      var scrim = document.querySelector(".drawer-scrim");
      var toggle = document.querySelector(".menu-toggle");
      if (!bar || !scrim || !toggle) return;
      function setOpen(open) {
        bar.classList.toggle("open", open);
        scrim.classList.toggle("show", open);
        toggle.setAttribute("aria-expanded", open ? "true" : "false");
        toggle.setAttribute("aria-label", open ? "關閉選單" : "開啟選單");
      }
      if (target.closest(".menu-toggle")) setOpen(!bar.classList.contains("open"));
      if (target.closest(".drawer-scrim") || target.closest(".side-item")) setOpen(false);
    });
  `;
}

function snippetCopyScript(): string {
  return `
    document.addEventListener("click", async function (event) {
      var target = event.target;
      var button = target && target.closest ? target.closest("[data-copy-snippet]") : null;
      if (!button || button.disabled || button.snippetCopying) return;
      var card = button.closest(".snippet-card");
      var status = card.querySelector("[data-snippet-copy-status]");
      var label = button.querySelector("span");
      var title = button.getAttribute("aria-label").replace(/^(再複製一次|複製)/, "");
      button.snippetCopying = true;
      status.textContent = "";
      try {
        var response = await fetch("/copy-snippet", {
          method: "POST",
          body: new URLSearchParams({ snippet_id: button.getAttribute("data-copy-snippet") }),
        });
        if (!response.ok || !(await response.json()).ok) throw new Error("copy failed");
        card.classList.add("copied");
        button.classList.add("quiet");
        button.setAttribute("aria-label", "再複製一次" + title);
        label.textContent = "已複製！";
        status.textContent = "已複製" + title + "。";
      } catch (error) {
        label.textContent = "複製失敗";
        status.textContent = "複製失敗，請再試一次。";
      } finally {
        button.snippetCopying = false;
        clearTimeout(button.snippetCopyTimer);
        button.snippetCopyTimer = setTimeout(function () {
          label.textContent = card.classList.contains("copied") ? "✓ 已複製" : "複製";
        }, 1500);
      }
    });
  `;
}

function courseSectionScript(): string {
  return `
    function initializeCourseSections() {
    document.querySelectorAll("[data-course-section]").forEach(function (section) {
      var key = "vpod.course." + section.getAttribute("data-course-section") + ".collapsed";
      try { section.open = sessionStorage.getItem(key) !== "true"; } catch (error) {}
      section.addEventListener("toggle", function () {
        try { sessionStorage.setItem(key, String(!section.open)); } catch (error) {}
      });
    });
    }
    initializeCourseSections();
  `;
}

function organizeSettings(html: string, view: ClassroomAppView): string {
  const cards: string[] = [];
  const updated = html.replace(/<section class="tile"><div class="tile-head"><h2>(連線|模型|環境)<\/h2>([\s\S]*?)<\/section>/g,
    (_card, title: string, rest: string) => {
      const headEnd = rest.indexOf("</div>") + 6;
      const head = `<div class="tile-head"><h2>${title}</h2>${rest.slice(0, headEnd)}`;
      let body = rest.slice(headEnd);
      let actions = "";
      let reminder = "";
      const moveForm = (action: string) => {
        body = body.replace(new RegExp(`<form[^>]*action="/${action}">[\\s\\S]*?</form>`), (form) => {
          actions += form;
          return "";
        });
      };
      if (title === "連線") {
        moveForm("clear");
        if (actions && !view.connectionError && view.connectionNotice === COPIED_KEY_NOTICE) {
          const feedback = connectionFeedback(view);
          body = body.replace(feedback, "");
          const speech = `<div class="mascot-speech">${feedback}<button type="button" class="mascot-speech-close" aria-label="收起法鬥台詞">知道啦</button></div>`;
          body = body.replace('class="connection-mascot"', 'class="connection-mascot mascot-waiting mascot-speaking"')
            .replace('<div class="mascot-traveler">', `${speech}<div class="mascot-traveler">`);
        }
      } else if (title === "模型") {
        body = body.replace(/<div class="model-update"[\s\S]*?<\/div><\/div>/, (block) => {
          reminder = block;
          return "";
        });
        moveForm("reload");
        if (view.connected && view.canCopyKey) { actions = ""; reminder = ""; }
      } else {
        moveForm("environment-check");
        body = body.replace('action="/environment"', 'action="/environment" id="settings-environment"');
        body = body.replace(/<button[\s\S]*?<\/button>/, (button) => {
          actions += button.replace('<button ', '<button form="settings-environment" ');
          return "";
        });
        body = body.replace(/<form[^>]*data-abort-install[\s\S]*?<\/form>/, (abort) => {
          actions += abort;
          return "";
        });
        const missing = view.tools.filter((tool) => tool.readiness !== "ready").length;
        const summary = !view.tools.length ? "尚未檢查工具"
          : view.environmentInstalling ? "正在安裝工具…"
          : environmentChecking(view) ? "正在檢查工具…"
          : missing ? `尚缺 ${missing} 項工具` : "所有工具已就緒";
        // 安裝中展開工具清單，學生直接看到每個工具的階段。
        const open = view.environmentInstalling ? " open" : "";
        body = body.replace(/<div class="tools">([\s\S]*?)<\/div>/,
          `<p class="environment-summary">${summary}</p><details class="environment-tools"${open}><summary>查看與選擇工具</summary><div class="tools">$1</div></details>`);
      }
      cards.push(`<section class="tile settings-card${title === "環境" ? " environment-card" : ""}" data-setting="${title}">${head}<div class="settings-content">${body}</div>${reminder}<div class="settings-actions">${actions}</div></section>`);
      return "";
    });
  if (cards.length !== 3) return html;
  const firstRow = view.canCopyKey ? cards.slice(0, 2).join("")
    : `${connectionGate(view)}${modelCardNeeded(view) ? cards[1] : ""}`;
  return updated.replace('<div class="modules">', `<div class="modules"><div class="settings-grid">${firstRow}</div>${projectFolderRow(view)}${cards[2]}`);
}

function loginMethodChip(view: ClassroomAppView): string {
  if (!view.loginMethod) return "";
  return `<span class="login-method">${view.loginMethod === "google" ? "Google 登入" : "暱稱登入"}</span>`;
}

/** Before the student connects, the page head says so. Once connected, the 連線 card shows who is connected. */
function settingsHead(view: ClassroomAppView): string {
  const text = "<h2>教室設定</h2><p>連線、模型與開發環境。</p>";
  if (view.canCopyKey) return `<header class="page-head">${text}</header>`;
  return `<header class="page-head connection-head"><div>${text}</div><span class="connection-pill">${view.connecting ? "登入中…" : "未連線"}</span></header>`;
}

export function renderPage(view: ClassroomAppView): string {
  const tag = view.connected
    ? `<span class="badge">已連線</span>`
    : `<span class="badge off">未連線</span>`;
  let html = basePage(view).replace(
    `<section class="tile"><h2>連線</h2>`,
    `<section class="tile"><div class="tile-head"><h2>連線</h2>${tag}</div>`,
  );
  html = html.replace(/<header class="bar">[\s\S]*?<\/header>/, sideMenu("settings"));
  html = html.replace(
    /<section class="tile"><h2>資料夾<\/h2>[\s\S]*?<\/section>/,
    "",
  );
  const modelCount = view.allowedModels?.length ?? (view.modelId ? 1 : 0);
  const modelTag = modelCount
    ? `<span class="badge">課堂可用 ${modelCount} 個</span>`
    : `<span class="badge off">${view.connected ? "無課堂模型" : "未連線"}</span>`;
  html = html.replace(
    `<section class="tile"><h2>模型</h2>`,
    `<section class="tile"><div class="tile-head"><h2>模型</h2>${modelTag}</div>`,
  );
  html = html.replace(
    /<p class="mode-line">[\s\S]*?<\/p>/,
    "",
  );
  html = html.replaceAll(">Classroom</button>", ">課堂</button>");
  html = html.replaceAll(">Native</button>", ">個人</button>");
  const envReady = view.tools.length > 0 && view.tools.every((tool) => tool.readiness === "ready");
  const envTag = envReady
    ? `<span class="badge">已就緒</span>`
    : environmentChecking(view) ? `<span class="badge off">檢查中</span>`
    : `<span class="badge off">未完成</span>`;
  html = html.replace(
    `<section class="tile"><h2>環境</h2>`,
    `<section class="tile"><div class="tile-head"><h2>環境</h2>${envTag}</div>`,
  );
  html = html.replaceAll(`<em>未安裝</em>`, `<em class="missing">未安裝</em>`);
  if (!view.tools.some((tool) => tool.selected)) {
    html = html.replace(
      `<button type="submit" class="go">確認安裝</button>`,
      `<button type="submit" class="go" disabled>確認安裝</button>`,
    );
  }
  if (view.connected && view.canCopyKey) {
    const off = view.commandRunning ? " disabled" : "";
    const course = view.courseTitle
      ? `<p class="course-title">${escapeHtml(view.courseTitle)}</p>`
      : "";
    const meta = [view.sessionTitle, view.displayName]
      .filter((value): value is string => Boolean(value))
      .map((value) => `<span>${escapeHtml(value)}</span>`)
      .join('<span class="connection-separator" aria-hidden="true">·</span>');
    const identity = course || meta
      ? `<div class="connection-identity">${course}${meta ? `<p class="connection-meta">${meta}${loginMethodChip(view)}</p>` : ""}</div>`
      : "";
    const mascot = `<div class="classroom-update-home"><div class="classroom-update">${connectionMascot}${classroomUpdateControl(view, restartHtml(view))}</div></div>`;
    const block = `${identity}<div class="key-row"><p>API Key 已設定</p><form method="post" action="/copy"><button type="submit" class="connection-copy" aria-label="複製 Classroom API Key"${off}>${COPY_ICON}<span>複製</span></button></form></div>${mascot}<form method="post" action="/clear"><button type="submit" class="connection-clear"${off}>清除連線</button></form>`;
    html = html.replace(
      /<form method="post" action="\/copy">[\s\S]*?<\/form>\s*<form method="post" action="\/clear">[\s\S]*?<\/form>/,
      block,
    );
    html = html.replace(
      `<p class="detail">Classroom API Key 已設定。</p>`,
      "",
    );
  }
  html = html.replace(
    `<div class="modules">`,
    `${settingsHead(view)}<div class="modules">`,
  );
  if (view.catalog?.actions.length) {
    html = html.replace(/<table>[\s\S]*?<\/table>/, installActionCards(view));
  }
  html = organizeSettings(html, view);
  html = splitCourseCards(html, view);
  const extra = `<style>
    .display { display: none; }
    ${SHELL_LAYOUT_STYLES}
    .course-section > summary { cursor: pointer; list-style: none; border-radius: 6px; }
    .course-section > summary::-webkit-details-marker { display: none; }
    .course-section > summary:focus-visible { outline: 2px solid var(--accent); outline-offset: 4px; }
    .course-chevron { width: 20px; height: 20px; flex-shrink: 0; color: var(--muted); }
    .course-section[open] > summary .course-chevron { transform: rotate(90deg); }
    .course-content { display: flex; flex-direction: column; gap: 12px; margin-top: 12px; }
    .project-folder-row { grid-column: 1 / -1; display: flex; align-items: center; flex-wrap: wrap; gap: 10px; padding: 12px 18px; border: 1px solid var(--line); border-radius: 10px; background: var(--input); font-size: 13px; }
    .project-folder-info { flex: 1 1 200px; min-width: 0; }
    .project-folder-info .hint { font-size: 12px; }
    .folder-path { margin-top: 4px; overflow-wrap: anywhere; }
    .project-folder-row > .error, .project-folder-row > .hint { flex-basis: 100%; }
    .badge { display: inline-flex; align-items: center; min-height: 22px; padding: 0 8px; border-radius: 999px; background: light-dark(rgba(16, 163, 127, 0.10), rgba(78, 203, 157, 0.13)); color: light-dark(#0a7d5c, #4ecb9d); font-size: 12px; font-weight: 600; }
    .badge.off { background: light-dark(#f4f4f4, #303030); color: light-dark(#6e6e6e, #a6a6a6); }
    .connection-identity { display: flex; flex-direction: column; gap: 6px; margin-bottom: 10px; }
    .course-title { font-size: 1.15rem; line-height: 1.5; font-weight: 600; overflow-wrap: anywhere; }
    .connection-meta { display: flex; align-items: baseline; flex-wrap: wrap; gap: 4px 8px; color: var(--muted); font-size: 13px; line-height: 1.6; }
    .connection-meta > span { min-width: 0; overflow-wrap: anywhere; }
    .connection-separator { opacity: 0.5; }
    .login-method { display: inline-flex; align-items: center; padding: 0 8px; border: 1px solid var(--line); border-radius: 999px; font-size: 11px; line-height: 20px; }
    .connection-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
    .connection-pill { flex-shrink: 0; margin-top: 4px; padding: 3px 10px; border: 1px solid var(--line); border-radius: 999px; color: var(--muted); font-size: 12px; }
    .settings-card.connection-gate { grid-column: 1 / -1; align-items: center; gap: 12px; padding: 32px 18px; text-align: center; }
    .connection-gate-mascot { width: 120px; height: 120px; object-fit: contain; }
    h2.connection-gate-title { color: var(--text); font-size: 18px; font-weight: 600; }
    .connection-gate .connection-feedback, .connection-gate .model-update { max-width: 28rem; text-align: left; }
    .connection-steps { margin: 0; padding-left: 1.3em; color: var(--muted); font-size: 13px; line-height: 1.9; text-align: left; }
    .connection-steps b { color: var(--text); }
    .connection-gate .settings-actions { justify-content: center; min-height: 0; padding-top: 4px; border-top: 0; }
    .connection-gate .settings-actions button { min-width: 180px; }
    .connection-gate ~ .settings-card { grid-column: 1 / -1; }
    .connection-spinner { width: 36px; height: 36px; border: 3px solid var(--line); border-top-color: var(--accent); border-radius: 50%; animation: connection-spin 0.8s linear infinite; }
    @keyframes connection-spin { to { transform: rotate(360deg); } }
    @media (prefers-reduced-motion: reduce) { .connection-spinner { animation-duration: 3s; } }
    /* The walking 法鬥超人 in the 連線 card is small, so the card is not much taller than the model card. */
    [data-setting="連線"] .classroom-update-home { min-height: 150px; padding-bottom: 8px; }
    [data-setting="連線"] .classroom-update-home .connection-mascot { height: 80px; min-height: 80px; flex-basis: 80px; }
    [data-setting="連線"] .classroom-update-home .connection-mascot.mascot-speaking { height: auto; flex-basis: auto; padding-bottom: 80px; }
    [data-setting="連線"] .mascot-traveler { width: 76px; }
    [data-setting="連線"] .connection-identity { margin-bottom: 0; }
    .tool em { color: var(--text); }
    .tool em.missing { color: var(--muted); }
    .tool em.needs-repair { color: light-dark(#9a4a08, #fbbf24); }
    .tool-action { flex-shrink: 0; padding: 1px 8px; border: 1px solid light-dark(#dfe3e8, #404044); border-radius: 999px; color: var(--muted); font-size: 12px; }
    .install-card { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 12px; width: 100%; padding: 12px; border: 1px solid light-dark(#dfe3e8, #404044); border-radius: 12px; background: light-dark(#f8fafc, #252528); }
    .install-card.installed { border-color: light-dark(#6ee7b7, #1f5a45); }
    .install-number { flex-shrink: 0; display: grid; place-items: center; width: 32px; height: 32px; border-radius: 8px; background: light-dark(#0d0d0d, #ececec); color: light-dark(#ffffff, #0d0d0d); font: 700 16px Consolas, "Cascadia Mono", monospace; }
    .install-card.installed .install-number { background: light-dark(#047857, #6ee7b7); }
    .install-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
    .install-line { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 8px; min-height: 32px; }
    .install-line strong { min-width: 0; overflow-wrap: anywhere; }
    .install-main .hint { font-size: 13px; }
    .install-card > form { flex-shrink: 0; }
    .install-card > .install-open-error { flex-basis: 100%; margin-left: 44px; }
    .kind-tag { display: inline-flex; align-items: center; min-height: 22px; padding: 0 8px; border-radius: 999px; background: light-dark(rgba(13, 13, 13, 0.06), rgba(255, 255, 255, 0.09)); color: var(--muted); font-size: 12px; font-weight: 600; }
    .kind-tag[data-kind="package"] { background: light-dark(#dbeafe, #172f50); color: light-dark(#1e40af, #93c5fd); }
    .kind-tag[data-kind="skill"] { background: light-dark(#ede9fe, #35254e); color: light-dark(#6d28d9, #c4b5fd); }
    .kind-tag[data-kind="mcp"] { background: light-dark(#d1fae5, #163c30); color: light-dark(#065f46, #6ee7b7); }
    .snippet-card { display: flex; align-items: flex-start; gap: 12px; width: 100%; padding: 12px; border: 1px solid light-dark(#dfe3e8, #404044); border-radius: 12px; background: light-dark(#f8fafc, #252528); }
    .snippet-card.copied { border-color: light-dark(#6ee7b7, #1f5a45); }
    .snippet-number { flex-shrink: 0; display: grid; place-items: center; width: 32px; height: 32px; border-radius: 8px; background: light-dark(#0d0d0d, #ececec); color: light-dark(#ffffff, #0d0d0d); font: 700 16px Consolas, "Cascadia Mono", monospace; }
    .snippet-card.copied .snippet-number { background: light-dark(#047857, #6ee7b7); }
    .snippet-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
    .snippet-line { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 8px; min-height: 32px; }
    .snippet-line strong { min-width: 0; overflow-wrap: anywhere; }
    .snippet-hint { display: inline-flex; align-items: center; min-height: 22px; max-width: 100%; padding: 0 8px; border-radius: 999px; background: light-dark(rgba(13, 13, 13, 0.06), rgba(255, 255, 255, 0.09)); color: var(--muted); font-size: 12px; font-weight: 600; overflow-wrap: anywhere; }
    .snippet-peek summary { width: fit-content; margin-top: 4px; color: var(--muted); font-size: 12px; cursor: pointer; }
    .snippet-code { width: 100%; max-height: 12rem; margin-top: 6px; overflow: auto; padding: 12px; border: 1px solid var(--line); border-radius: 10px; background: var(--input); line-height: 1.6; white-space: pre-wrap; overflow-wrap: anywhere; }
    main .snippet-card > button { flex-shrink: 0; display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; }
    .snippet-card > button svg { width: 14px; height: 14px; }
    .snippet-card.copied > button svg { display: none; }
    .confirm-dialog { position: fixed; inset: 0; z-index: 90; display: grid; place-items: center; padding: 24px; background: light-dark(rgba(20, 20, 20, 0.32), rgba(0, 0, 0, 0.52)); }
    .confirm-panel { width: min(36rem, 100%); max-height: min(70dvh, 32rem); overflow: hidden; display: flex; flex-direction: column; gap: 12px; padding: 16px; border-radius: 16px; background: var(--tile); border: 1px solid var(--line); }
    .confirm-panel > :not(pre) { flex-shrink: 0; }
    .confirm-panel h2 { font-size: 20px; font-weight: 600; color: var(--text); }
    .confirm-panel pre { max-height: 40vh; overflow: auto; }
    .confirm-panel .pending { max-height: min(12dvh, 5rem); min-height: 0; flex-shrink: 1; }
    .confirm-panel [data-install-output] { height: min(32dvh, 16rem); max-height: min(32dvh, 16rem); min-height: 0; flex: 0 1 16rem; padding: 14px 16px; border-radius: 10px; border: 1px solid #30363d; background: #0d1117; color: #e6edf3; font-family: "Cascadia Code", "Cascadia Mono", Consolas, monospace; font-size: 13px; line-height: 1.65; white-space: pre-wrap; overflow-wrap: anywhere; color-scheme: dark; }
    .confirm-panel [hidden] { display: none; }
    .confirm-panel [data-reserved] { visibility: hidden; }
    .confirm-panel button { min-height: 34px; padding: 8px 16px; border-radius: 999px; border: 1px solid transparent; background: var(--accent); color: var(--on-accent); font-size: 13px; font-weight: 500; }
    .confirm-panel button.quiet { background: light-dark(#ffffff, #212121); color: light-dark(#0d0d0d, #ececec); border-color: light-dark(#e6e6e6, #3d3d3d); }
    .restart { color: light-dark(#9a4a08, #fbbf24); }
    .settings-grid { grid-column: 1 / -1; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
    .settings-card { gap: 16px; padding: 18px; }
    .settings-card .tile-head { padding-bottom: 12px; border-bottom: 1px solid var(--line); }
    .settings-content { display: flex; flex-direction: column; gap: 10px; flex: 1; min-width: 0; container-type: inline-size; }
    .settings-content label { font-size: 13px; color: var(--muted); }
    .settings-content input { color: var(--text); }
    .model-client { display: grid; grid-template-columns: minmax(0, 1fr) auto 104px; align-items: center; gap: 6px; min-width: 0; }
    .model-client + .model-client { border-top: 1px solid var(--line); padding-top: 14px; margin-top: 4px; }
    .client-head { display: contents; }
    .adapter-row { min-width: 0; }
    .adapter-label { display: flex; align-items: center; gap: 8px; line-height: 1.4; font-size: 13px; color: var(--text); }
    .adapter-label svg { width: 20px; height: 20px; flex-shrink: 0; }
    .client-light { position: relative; display: inline-block; width: 6px; height: 6px; border-radius: 50%; flex-shrink: 0; background: light-dark(#b58a39, #c5a15b); box-shadow: 0 0 0 2px light-dark(rgba(181, 138, 57, 0.08), rgba(197, 161, 91, 0.09)); }
    .client-light:focus-visible::after { content: attr(title); position: absolute; top: 14px; left: -6px; z-index: 10; padding: 6px 8px; border-radius: 6px; border: 1px solid var(--line); background: var(--tile); color: var(--text); font-size: 11px; white-space: nowrap; }
    .client-light.detected { background: light-dark(#4b9274, #70b697); box-shadow: 0 0 0 2px light-dark(rgba(75, 146, 116, 0.08), rgba(112, 182, 151, 0.09)); }
    .client-light.health-yellow { background: #c9932b; }
    .client-light.health-red { background: #c95757; }
    .client-flow { grid-column: 1 / -1; position: relative; height: 2px; border-radius: 1px; overflow: hidden; background: light-dark(#ececec, #333333); transition: background-color 400ms ease-out; }
    .client-flow::after { content: ""; position: absolute; inset: 0 auto 0 0; width: 35%; background: linear-gradient(90deg, transparent, var(--accent), transparent); opacity: 0; transform: translateX(-100%); transition: opacity 400ms ease-out; animation: client-flow 1.6s cubic-bezier(0.45, 0, 0.55, 1) infinite; }
    .client-flow.flowing { background: color-mix(in srgb, var(--accent) 22%, light-dark(#ececec, #333333)); }
    .client-flow.flowing::after { opacity: 1; }
    /* The band is 35% of the line, so 286% of its own width carries it off the far end. */
    @keyframes client-flow { to { transform: translateX(286%); } }
    @media (prefers-reduced-motion: reduce) { .client-flow::after { animation: none; } }
    main .client-modes button { min-height: 30px; padding: 5px 10px; font-size: 12px; }
    @container (max-width: 330px) {
      .model-client { grid-template-columns: minmax(0, 1fr) auto; }
      .adapter-row { grid-column: 2; width: 104px; justify-self: end; }
    }
    .allowed-models { padding-top: 12px; border-top: 1px solid var(--line); font-size: 13px; }
    .allowed-models summary { cursor: pointer; color: var(--muted); }
    .allowed-models summary span { margin-left: 6px; }
    .allowed-model-list { list-style: none; display: flex; flex-direction: column; gap: 8px; margin: 12px 0 0; padding: 0; }
    .allowed-model-list li { padding: 8px 10px; border-radius: 8px; background: var(--input); overflow-wrap: anywhere; font-size: 12px; }
    .allowed-models > .hint { margin-top: 10px; }
    .adapter-select { display: block; position: relative; min-width: 0; }
    .adapter-select select { appearance: none; width: 100%; height: 34px; border: 1px solid var(--line); border-radius: 8px; background: var(--input); color: var(--text); font: inherit; font-size: 12px; padding: 5px 24px 5px 8px; cursor: pointer; }
    .adapter-select select:disabled { cursor: default; opacity: 0.5; }
    .adapter-select svg { position: absolute; right: 8px; top: 50%; transform: translateY(-50%); width: 12px; height: 12px; color: var(--muted); pointer-events: none; }
    .settings-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; min-height: 53px; padding-top: 12px; border-top: 1px solid var(--line); }
    .settings-actions .modes { width: auto; }
    .environment-card { grid-column: 1 / -1; }
    .environment-card .settings-actions { justify-content: flex-end; }
    .connection-error { display: flex; align-items: flex-start; gap: 8px; width: 100%; min-width: 0; padding: 10px 12px; border-radius: 10px; background: light-dark(#fef2f2, #40272b); color: light-dark(#b91c1c, #fca5a5); font-size: 13px; line-height: 1.6; }
    .connection-error svg { width: 16px; height: 16px; flex-shrink: 0; margin-top: 2px; }
    .connection-error p { min-width: 0; overflow-wrap: anywhere; }
    .connection-feedback:empty { display: none; }
    .connection-feedback { min-width: 0; width: 100%; }
    .connection-message { display: flex; align-items: flex-start; gap: 8px; width: 100%; min-width: 0; padding: 10px 12px; border-radius: 10px; background: light-dark(#fff7ed, #3b3024); color: light-dark(#9a3412, #fed7aa); font-size: 13px; line-height: 1.6; }
    .connection-message svg { width: 16px; height: 16px; flex-shrink: 0; margin-top: 2px; }
    .connection-message p { min-width: 0; overflow-wrap: anywhere; }
    .model-update { display: flex; align-items: flex-start; gap: 8px; padding: 10px 12px; border-radius: 10px; background: light-dark(#f1f5f9, #2d333b); color: var(--muted); font-size: 12px; line-height: 1.6; }
    .model-update svg { width: 16px; height: 16px; flex-shrink: 0; margin-top: 2px; }
    .environment-summary { font-weight: 600; }
    .environment-tools > summary { cursor: pointer; color: var(--muted); font-size: 13px; }
    .environment-tools .tools { margin-top: 12px; }
    .tool-stage { color: var(--muted); font-size: 13px; }
    @media (max-width: 40rem) { .settings-grid { grid-template-columns: 1fr; } }
    .key-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .key-row p { color: var(--muted); font-size: 13px; }
    .key-row form { flex-shrink: 0; }
    ${connectionMascotStyles}
    ${SHELL_CONTROL_STYLES}
    main button.stop { background: transparent; color: light-dark(#b91c1c, #f87171); border-color: light-dark(rgba(185, 28, 28, 0.35), rgba(248, 113, 113, 0.35)); }
    main .modes { border-radius: 999px; padding: 2px; background: light-dark(#f4f4f4, #303030); border: 1px solid light-dark(#e6e6e6, #3d3d3d); }
    main .modes button { background: transparent; color: var(--text); border-color: transparent; }
    main .modes button.on { background: var(--accent); color: var(--on-accent); }
    main button.connection-copy { display: inline-flex; align-items: center; gap: 6px; padding: 6px 10px; background: transparent; color: var(--muted); border-radius: 8px; }
    .connection-copy svg { width: 16px; height: 16px; }
    main button.connection-clear { padding: 6px 0; background: transparent; color: var(--muted); border-radius: 6px; font-size: 12px; font-weight: 400; }
    main button.connection-copy:hover:not(:disabled) { background: var(--input); color: var(--text); }
    main button.connection-clear:hover:not(:disabled) { color: light-dark(#b91c1c, #f87171); }
    ${classroomUpdateStyles}
  </style>
  <script>${drawerScript()}${powerMenuScript}${installProgressScript}${environmentProgressScript}${snippetCopyScript()}${courseSectionScript()}${connectionMascotScript}${classroomUpdateScript}${settingsActionsScript}${modelStatusScript}
  </script>`;
  return html.replace("</body>", `${extra}</body>`);
}

export type InspectorView = CaptureList & { recording: boolean };

function recorderBar(recording: boolean): string {
  const state = recording
    ? `<span class="pi-rec-dot" aria-hidden="true"></span><div><strong>錄製中</strong>`
    : `<div><strong>未錄製</strong>`;
  const toggle = recording
    ? `<form method="post" action="/prompt-capture/pause"><button type="submit" class="quiet">暫停</button></form>`
    : `<form method="post" action="/prompt-capture/start"><button type="submit">開始錄製</button></form>`;
  return `<section class="tile pi-recorder"><div class="pi-rec-state">${state}<p class="hint">只記在這台電腦的記憶體，最多 ${CAPTURE_LIMIT} 筆，關掉 VansPod 就清除。只有切到「課堂」的客戶端會被記錄。</p></div></div><div class="pi-rec-actions">${toggle}<form method="post" action="/prompt-capture/clear"><button type="submit" class="quiet">清除</button></form></div></section>`;
}

// 法鬥超人在頁首標題右邊巡邏，一圈的時間依寬度重算。
const headPatrol = fittedPatrol(".pi-head");

// 錄製列的按鈕改用 fetch 換掉錄製列，整頁不重載，法鬥才不會每按一次就重新進場。
const recorderActionsScript = `
  document.addEventListener("submit", async function (event) {
    var form = event.target;
    if (!form?.matches?.('form[action^="/prompt-capture/"]')) return;
    event.preventDefault();
    var bar = form.closest(".pi-recorder");
    bar.querySelectorAll("button").forEach(function (button) { button.disabled = true; });
    try {
      var response = await fetch(form.action, { method: "POST" });
      if (!response.ok) throw new Error("recorder action failed");
      var next = new DOMParser().parseFromString(await response.text(), "text/html").querySelector(".pi-recorder");
      if (!next) throw new Error("recorder bar unavailable");
      bar.replaceWith(next);
      document.dispatchEvent(new Event("pi-refresh"));
    } catch (error) {
      bar.querySelectorAll("button").forEach(function (button) { button.disabled = false; });
    }
  });
`;

/** Prompt 觀察室：與教室設定共用頁殼、側欄、主題與行動版抽屜。 */
export function renderInspectorPage(view: InspectorView): string {
  const list: CaptureList = { captures: view.captures, dropped: view.dropped };
  // 頁面腳本拿同一份資料接手重繪；JSON 裡的 < 不能結束 script 元素。
  const data = JSON.stringify(list).replace(/</g, "\\u003c");
  return `${documentHead()}
<body>
  ${sideMenu("inspector")}
  <main class="inspector-main">
    <header class="page-head pi-head"><div class="pi-head-text"><h2>Prompt 觀察室</h2><p>看看 Coding Agent 每次送給模型的完整內容。</p></div>${connectionMascot}</header>
    ${recorderBar(view.recording)}
    <div id="pi-app">${inspectorBody(list, { selected: null, view: "parts", raw: "sent" })}</div>
  </main>
  <script type="application/json" id="pi-data">${data}</script>
  <style>
    ${SHELL_LAYOUT_STYLES}
    ${SHELL_CONTROL_STYLES}
    main.inspector-main { width: min(72rem, 100%); }
    #pi-app { margin-top: 12px; }
    .inspector-main .tile { gap: 12px; padding: 18px; min-width: 0; }
    .inspector-main .hint { color: var(--muted); font-size: 13px; line-height: 1.6; }
    .pi-recorder { flex-direction: row; align-items: center; justify-content: space-between; flex-wrap: wrap; }
    .pi-rec-state { display: flex; align-items: flex-start; gap: 10px; min-width: 0; flex: 1 1 22rem; }
    .pi-rec-state strong { font-size: 14px; }
    .pi-rec-dot { width: 10px; height: 10px; margin-top: 5px; border-radius: 50%; background: #e5484d; box-shadow: 0 0 0 4px rgba(229, 72, 77, 0.15); flex-shrink: 0; animation: pi-pulse 1.6s ease-in-out infinite; }
    @keyframes pi-pulse { 50% { opacity: 0.35; } }
    @media (prefers-reduced-motion: reduce) { .pi-rec-dot { animation: none; } }
    .pi-rec-actions { display: flex; gap: 8px; }
    .pi-head { display: flex; align-items: flex-end; flex-wrap: wrap; gap: 0 16px; }
    .pi-head-text { flex: 0 1 auto; padding-bottom: 12px; }
    /* 巡邏範圍撐滿標題右邊；一圈的時間依寬度重算，步速與教室設定一致。 */
    .pi-head .connection-mascot { flex: 1 1 260px; height: 144px; }
    ${connectionMascotStyles}
    ${headPatrol.styles}
    ${INSPECTOR_STYLES}
  </style>
  ${headPatrol.sheet}
  <script>${drawerScript()}${powerMenuScript}${connectionMascotScript}${headPatrol.script}${recorderActionsScript}${inspectorScript()}</script>
</body>
</html>`;
}
// The page actions of 遠端 Agent: post without a reload, then redraw the page body from the answer.
// settingsBusy is the name that modelStatusScript reads to hold the status poll while an action runs.
const remoteAgentActionsScript = `
  var settingsBusy = false;
  document.addEventListener("submit", async function (event) {
    var form = event.target;
    if (!form?.matches?.('form[action="/local-tools"], form[action="/local-tool-approval"], form[action="/remote-agent-log-stop"], form[action="/auto-approval-start"], form[action="/auto-approval-stop"]')) return;
    event.preventDefault();
    if (settingsBusy) return;
    settingsBusy = true;
    var app = document.getElementById("remote-app");
    app.querySelector(".remote-action-error")?.remove();
    var body = new URLSearchParams(new FormData(form));
    if (event.submitter?.name) body.set(event.submitter.name, event.submitter.value);
    var buttons = app.querySelectorAll("button");
    buttons.forEach(function (button) { button.disabled = true; });
    try {
      var response = await fetch(form.action, { method: "POST", headers: { "X-Remote-Agent": "1" }, body: body });
      if (!response.ok) throw new Error("remote agent action failed");
      var next = new DOMParser().parseFromString(await response.text(), "text/html").getElementById("remote-app");
      if (!next) throw new Error("remote agent page unavailable");
      keepRemoteAgentLogPlace(function () { app.replaceChildren(...next.childNodes); });
      form.closest("dialog")?.close();
    } catch (error) {
      buttons.forEach(function (button) { button.disabled = false; });
      var message = document.createElement("p");
      message.className = "error remote-action-error";
      message.setAttribute("role", "alert");
      message.textContent = "操作未完成，請再試一次。";
      app.prepend(message);
    } finally {
      settingsBusy = false;
    }
  });
`;

// Auto Approval on the page: 自動允許 ▾ opens the reminder dialog (not a browser dialog), and the
// status bar counts the time left down by itself between polls.
const autoApprovalScript = `
  document.addEventListener("click", function (event) {
    var item = event.target.closest && event.target.closest("[data-auto-approval]");
    var dialog = document.querySelector("[data-auto-dialog]");
    if (item && dialog) {
      dialog.querySelector("[data-auto-dialog-duration]").value = item.getAttribute("data-auto-approval");
      dialog.querySelector("[data-auto-dialog-label]").textContent = item.textContent;
      item.closest("details")?.removeAttribute("open");
      dialog.showModal();
      return;
    }
    if (event.target.closest && event.target.closest("[data-auto-dialog-cancel]")) dialog?.close();
  });
  setInterval(function () {
    document.querySelectorAll("[data-auto-ends-at]").forEach(function (time) {
      var seconds = Math.max(0, Math.ceil((Number(time.getAttribute("data-auto-ends-at")) - Date.now()) / 1000));
      time.textContent = "剩 " + Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
    });
  }, 1000);
`;

/** The reminder before Auto Approval starts (ADR 0014). It stays outside #remote-app, so the poll does not redraw it. */
const AUTO_APPROVAL_DIALOG = `<dialog class="auto-dialog" data-auto-dialog aria-label="打開自動允許"><form method="post" action="/auto-approval-start"><input type="hidden" name="duration" value="10" data-auto-dialog-duration>`
  + `<h3>${BOLT}打開自動允許（<span data-auto-dialog-label>10 分鐘</span>）</h3>`
  + `<p>自動允許期間，Agent 可以不經過你，直接執行指令、寫入檔案和儲存圖片。</p>`
  + `<p class="auto-dialog-warn">如果你的 Agent 會讀網頁或電子郵件，那些內容可能藏著給 Agent 的指令。</p>`
  + `<p class="auto-dialog-warn">Agent 可以不問你就讀取這台電腦上的檔案（機密檔案除外），並把內容送到遠端。</p>`
  + `<p class="hint">下面這兩種情況仍然會問你：</p><ul class="hint"><li>碰到機密檔案，例如 <code>.env</code>、私密金鑰</li><li>刪除專案資料夾以外的檔案</li></ul>`
  + `<p class="hint">排隊中的確認也會一起允許。你隨時可以按「停止自動允許」。</p>`
  + `<div class="auto-dialog-actions"><button type="button" data-auto-dialog-cancel>取消</button><button type="submit" class="auto-dialog-ok">確定打開</button></div></form></dialog>`;

const REMOTE_AGENT_STYLES = `
    main.remote-main { width: min(72rem, 100%); }
    main.remote-main, .auto-dialog { --auto: light-dark(#7c3aed, #a78bfa); --auto-err: light-dark(#c0362c, #ff7b72); }
    #remote-app { display: flex; flex-direction: column; gap: 12px; margin-top: 12px; }
    .remote-main .tile { gap: 10px; padding: 16px 18px; min-width: 0; }
    .remote-main .hint { color: var(--muted); font-size: 13px; line-height: 1.6; }
    .remote-status { flex-direction: row; align-items: center; flex-wrap: wrap; gap: 10px 16px; }
    .remote-status-main { display: flex; align-items: center; gap: 10px; flex: 1 1 20rem; min-width: 0; }
    .remote-status-main strong { font-size: 14px; overflow-wrap: anywhere; }
    .remote-dot { width: 9px; height: 9px; border-radius: 50%; background: var(--muted); flex-shrink: 0; }
    .remote-dot.on { background: var(--accent); box-shadow: 0 0 0 4px color-mix(in srgb, var(--accent) 18%, transparent); }
    .remote-chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 4px; }
    .remote-chip { display: inline-flex; align-items: center; gap: 4px; padding: 2px 8px; border-radius: 999px; background: var(--input); color: var(--muted); font-size: 12px; overflow-wrap: anywhere; }
    .remote-chip b { color: var(--text); font-weight: 600; }
    .remote-switch-row { display: flex; flex-direction: row; align-items: center; gap: 10px; font-size: 13px; white-space: nowrap; }
    /* 頁面的一般 button 樣式會改變開關大小，所以開關有自己的固定尺寸。 */
    main button.remote-switch { box-sizing: border-box; position: relative; width: 44px; height: 26px; min-width: 44px; min-height: 26px; max-height: 26px; padding: 0; line-height: 0; flex: 0 0 44px; border: 0; border-radius: 999px; background: var(--modes); }
    .remote-switch::after { content: ""; position: absolute; top: 50%; left: 3px; width: 20px; height: 20px; border-radius: 50%; background: #fff; box-shadow: 0 1px 3px rgba(0, 0, 0, 0.3); transform: translateY(-50%); transition: left 0.15s; }
    main button.remote-switch[aria-checked="true"] { background: var(--accent); }
    .remote-switch[aria-checked="true"]::after { left: calc(100% - 23px); }
    .remote-setup { flex-basis: 100%; margin: 0; padding: 10px 12px; border-radius: 8px; background: var(--input); color: var(--muted); font-size: 13px; overflow-wrap: anywhere; }
    .local-approval { border: 1px solid color-mix(in srgb, var(--accent) 60%, transparent); box-shadow: inset 4px 0 0 var(--accent); }
    .local-approval-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .local-approval-title { margin: 0; font-size: 15px; overflow-wrap: anywhere; }
    .local-approval-queue { margin-left: auto; }
    .local-approval-outside { color: light-dark(#b45309, #fbbf24); border-color: color-mix(in srgb, light-dark(#b45309, #fbbf24) 45%, transparent); }
    .local-approval-body { margin: 0; max-height: 16rem; overflow: auto; padding: 8px 10px; background: var(--input); border-radius: 6px; font-size: 13px; white-space: pre-wrap; overflow-wrap: anywhere; }
    main button.local-approval-full { align-self: flex-start; min-height: 0; background: none; color: var(--accent); padding: 0; text-decoration: underline; }
    .local-approval-timer { height: 4px; border-radius: 999px; background: var(--modes); overflow: hidden; }
    .local-approval-timer span { display: block; height: 100%; background: var(--accent); transition: width 1s linear; }
    .local-approval-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .local-approval-actions .hint { margin-right: auto; }
    main button.local-approval-deny { background: transparent; color: var(--text); border-color: var(--line); }
    .auto-bolt { width: 14px; height: 14px; flex-shrink: 0; }
    .remote-main .tile.remote-status.is-auto { border-color: color-mix(in srgb, var(--auto) 55%, transparent); box-shadow: inset 4px 0 0 var(--auto); }
    .remote-dot.auto { background: var(--auto); box-shadow: 0 0 0 4px color-mix(in srgb, var(--auto) 22%, transparent); }
    .remote-auto-line { flex-basis: 100%; display: flex; align-items: center; flex-wrap: wrap; gap: 6px 10px; padding: 10px 12px; border-radius: 8px; background: color-mix(in srgb, var(--auto) 12%, transparent); color: var(--auto); font-size: 13px; }
    .remote-auto-line .hint { flex: 1 1 18rem; }
    .remote-auto-time { font-family: Consolas, "Cascadia Mono", monospace; font-variant-numeric: tabular-nums; font-weight: 700; }
    main button.remote-auto-stop { min-height: 0; padding: 4px 12px; background: transparent; color: var(--auto); border: 1px solid color-mix(in srgb, var(--auto) 55%, transparent); }
    .remote-main .tile.local-approval.is-exception { border-color: color-mix(in srgb, var(--auto-err) 55%, transparent); box-shadow: inset 4px 0 0 var(--auto-err); }
    .local-approval-exception { display: flex; align-items: center; gap: 6px; margin: 0; font-size: 13px; color: var(--auto-err); }
    .auto-menu { position: relative; }
    .auto-menu-button { list-style: none; cursor: pointer; padding: 6px 14px; border-radius: 999px; border: 1px solid color-mix(in srgb, var(--auto) 55%, transparent); color: var(--auto); font-size: 13px; }
    .auto-menu-button::-webkit-details-marker { display: none; }
    .auto-menu-list { position: absolute; right: 0; bottom: calc(100% + 6px); z-index: 30; display: flex; flex-direction: column; min-width: 10rem; padding: 4px; border-radius: 10px; background: var(--tile, var(--bg)); border: 1px solid var(--line); box-shadow: 0 10px 30px rgba(0, 0, 0, 0.3); }
    main .auto-menu-list button { min-height: 0; text-align: left; padding: 8px 12px; border: 0; border-radius: 6px; background: transparent; color: var(--text); font-size: 13px; }
    main .auto-menu-list button:hover { background: var(--modes); }
    .auto-dialog { width: min(30rem, calc(100% - 32px)); padding: 20px 22px; border-radius: 14px; border: 1px solid var(--line); background: var(--tile, var(--bg)); color: var(--text); box-shadow: 0 20px 60px rgba(0, 0, 0, 0.4); font-size: 14px; line-height: 1.6; }
    .auto-dialog::backdrop { background: rgba(0, 0, 0, 0.45); }
    .auto-dialog form { display: flex; flex-direction: column; gap: 8px; }
    .auto-dialog h3 { display: flex; align-items: center; gap: 6px; margin: 0 0 4px; font-size: 16px; color: var(--auto); }
    .auto-dialog p, .auto-dialog ul { margin: 0; }
    .auto-dialog ul { padding-left: 1.2rem; }
    .auto-dialog .hint { color: var(--muted); font-size: 13px; }
    .auto-dialog-warn { color: var(--auto-err); }
    .auto-dialog-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 8px; }
    .auto-dialog-actions button { padding: 7px 16px; border-radius: 999px; border: 1px solid var(--line); background: transparent; color: var(--text); font: inherit; font-size: 13px; cursor: pointer; }
    .auto-dialog-actions .auto-dialog-ok { background: var(--auto); color: #fff; border-color: transparent; font-weight: 600; }
    ${REMOTE_AGENT_LOG_STYLES}`;

/** 遠端 Agent：Local Tool Access 的開關、確認卡片和 Remote Agent Log，與其他頁共用頁殼、側欄、主題與法鬥超人頁首。 */
export function renderRemoteAgentPage(view: ClassroomAppView): string {
  return `${documentHead()}
<body>
  ${sideMenu("remote-agent")}
  <main class="remote-main">
    <header class="page-head pi-head"><div class="pi-head-text"><h2>遠端 Agent</h2><p>看看 Agent 透過 MCP 在這台電腦做了哪些事。</p></div>${connectionMascot}</header>
    <div id="remote-app">${remoteAgentBody(view)}</div>
  </main>
  ${AUTO_APPROVAL_DIALOG}
  <style>
    ${SHELL_LAYOUT_STYLES}
    ${SHELL_CONTROL_STYLES}
    .pi-head { display: flex; align-items: flex-end; flex-wrap: wrap; gap: 0 16px; }
    .pi-head-text { flex: 0 1 auto; padding-bottom: 12px; }
    .pi-head .connection-mascot { flex: 1 1 260px; height: 144px; }
    ${connectionMascotStyles}
    ${headPatrol.styles}
    ${REMOTE_AGENT_STYLES}
  </style>
  ${headPatrol.sheet}
  <script>${drawerScript()}${powerMenuScript}${connectionMascotScript}${headPatrol.script}${remoteAgentActionsScript}${autoApprovalScript}${remoteAgentLogScript}${modelStatusScript}${approvalFullScript}</script>
</body>
</html>`;
}
