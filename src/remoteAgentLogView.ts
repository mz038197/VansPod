// The Remote Agent Log on the 遠端 Agent page, layout C: the list on the left (newest first) and
// the details of the chosen entry on the right. The status poll redraws only the list; the page
// loads the details of one entry from GET /remote-agent-log-entry, so the poll stays small.
import { escapeHtml } from "./html";
import { lineChanges } from "./lineChanges";
import { BASH_TIMEOUT_MS } from "./localCommands";
import { OUTSIDE_PROJECT_FOLDER_LABEL } from "./localToolApproval";
import { myToolName } from "./myTools";
import { APPROVAL_METHOD_LABELS, type RemoteAgentLogEntry } from "./remoteAgentLog";
import { SECRET_CONTENT_HIDDEN } from "./secretFile";

export type RemoteAgentLogView = { entries: RemoteAgentLogEntry[]; dropped: number };


const TOOL_LABELS: Record<string, string> = {
  local_status: "查看狀態",
  list_files: "列出檔案",
  read_file: "讀取檔案",
  write_file: "寫入檔案",
  bash: "執行指令",
  save_image: "儲存圖片",
  list_my_tools: "查看我的工具",
  use_my_tool: "使用我的工具",
};

const toolLabel = (tool: string) => TOOL_LABELS[tool] ?? tool;

/** The tool group of each tool: the filter chips and the rows use it. */
const TOOL_GROUPS: Record<string, string> = {
  local_status: "read",
  list_files: "read",
  read_file: "read",
  write_file: "write",
  bash: "bash",
  save_image: "image",
  list_my_tools: "read",
};

const toolGroup = (tool: string) => TOOL_GROUPS[tool] ?? "other";

/** An entry that the student should look at: it failed, or it did not run. */
const needsAttention = (entry: RemoteAgentLogEntry) => ["error", "denied", "refused", "timed_out", "stopped"].includes(entry.state);

type LogFilter = { id: string; label: string; test: (entry: RemoteAgentLogEntry) => boolean; alert?: boolean };

/**
 * The filter chips, in the order of the page. To add a chip, add one entry here.
 * Each row lists the ids of the chips that it matches in data-log-filters; the page filters by that list.
 */
export const LOG_FILTERS: LogFilter[] = [
  { id: "all", label: "全部", test: () => true },
  { id: "read", label: "讀取", test: entry => toolGroup(entry.tool) === "read" },
  { id: "write", label: "寫入", test: entry => toolGroup(entry.tool) === "write" },
  { id: "bash", label: "指令", test: entry => toolGroup(entry.tool) === "bash" },
  { id: "image", label: "圖片", test: entry => toolGroup(entry.tool) === "image" },
  { id: "auto", label: "自動允許", test: entry => entry.approval === "auto" },
  { id: "attention", label: "需要注意", test: needsAttention, alert: true },
];
const time = (ms: number) => new Date(ms).toLocaleTimeString("zh-TW", { hour12: false });

/** The state badge: its text and its color class. */
function badge(entry: RemoteAgentLogEntry): string {
  const [text, tone] = ((): [string, string] => {
    switch (entry.state) {
      case "waiting": return ["等待確認", "run"];
      case "running": return ["執行中", "run"];
      case "done": return [entry.tool === "bash" ? "結束代碼 0" : "完成", "ok"];
      case "error": return [entry.exitCode !== undefined ? `結束代碼 ${entry.exitCode}` : "失敗", "err"];
      case "denied": return ["沒有執行", "warn"];
      case "refused": return ["沒有執行", "warn"];
      case "timed_out": return [`超過 ${BASH_TIMEOUT_MS / 1000} 秒，已停止`, "warn"];
      case "stopped": return ["已停止", "warn"];
    }
  })();
  return `<span class="log-badge ${tone}">${escapeHtml(text)}</span>`;
}

/** The 「專案資料夾外」 mark of a call outside the Project Folder (ADR 0016), or "". */
function outsideTag(entry: RemoteAgentLogEntry): string {
  return entry.outside ? `<span class="log-outside">${OUTSIDE_PROJECT_FOLDER_LABEL}</span>` : "";
}

function approvalTag(entry: RemoteAgentLogEntry): string {
  return `<span class="log-approval ${entry.approval}">${escapeHtml(APPROVAL_METHOD_LABELS[entry.approval])}</span>`;
}

/** The key that changes when the entry changes, so the page reloads the details only then. */
function entryKey(entry: RemoteAgentLogEntry): string {
  return `${entry.id}:${entry.state}:${entry.approval}`;
}

function listKey(log: RemoteAgentLogView): string {
  return `${log.dropped}|${log.entries.map(entryKey).join(",")}`;
}

function row(entry: RemoteAgentLogEntry, selected: boolean): string {
  const target = entry.tool === "bash" ? `$ ${entry.target}` : entry.target;
  const filters = LOG_FILTERS.filter(filter => filter.test(entry)).map(filter => filter.id).join(" ");
  return `<button type="button" class="log-row" data-log-entry="${escapeHtml(entry.id)}" data-entry-key="${escapeHtml(entryKey(entry))}"`
    + ` data-approval="${escapeHtml(entry.approval)}" data-tool-group="${escapeHtml(toolGroup(entry.tool))}" data-log-filters="${escapeHtml(filters)}" aria-selected="${selected}">`
    + `<span class="log-name">${escapeHtml(toolLabel(entry.tool))}</span>`
    + `<span class="log-right">${outsideTag(entry)}${badge(entry)}<span>${escapeHtml(time(entry.startedAt))}</span></span>`
    + `<span class="log-target">${escapeHtml(Array.from(target).slice(0, 200).join(""))}</span></button>`;
}

/** The list. The newest entry is chosen until the student picks another one. */
export function logListBlock(log: RemoteAgentLogView): string {
  const rows = log.entries.map((entry, index) => row(entry, index === 0)).join("");
  const empty = log.entries.length === 0 ? `<p class="hint log-empty">Agent 還沒有使用這台電腦。</p>` : "";
  const none = `<p class="hint log-empty" data-log-none hidden>沒有符合的動作。</p>`;
  const dropped = log.dropped > 0 ? `<p class="hint">較早的 ${log.dropped} 筆紀錄已經丟掉了，只留最新的 ${log.entries.length} 筆。</p>` : "";
  return `<section class="tile log-list" role="listbox" aria-label="遠端 Agent 紀錄" data-log-list data-log-key="${escapeHtml(listKey(log))}">${dropped}${empty}${none}${rows}</section>`;
}

/** The filter chips, each with its count. A chip with alert turns red when its count is not 0. The page sets aria-pressed. */
export function logFiltersBlock(log: RemoteAgentLogView): string {
  const chips = LOG_FILTERS.map(filter => {
    const count = log.entries.filter(filter.test).length;
    const tone = filter.alert && count > 0 ? " has-attention" : "";
    return `<button type="button" class="log-filter${tone}" data-log-filter="${escapeHtml(filter.id)}" aria-pressed="${filter.id === "all"}">${escapeHtml(filter.label)}<span class="log-filter-count">${count}</span></button>`;
  }).join("");
  return `<div class="log-filters" data-log-filters>${chips}<span class="log-filters-space"></span><span class="hint">關掉 VansPod 就清除</span></div>`;
}

/** The status poll part of the log: the list and the filter chips, redrawn only when the key changes. */
export function logListStatus(log: RemoteAgentLogView) {
  return { key: listKey(log), html: logListBlock(log), filters: logFiltersBlock(log) };
}

// ---------- details ----------

function pre(html: string): string {
  return `<pre class="log-term">${html}</pre>`;
}

function result(entry: RemoteAgentLogEntry): Record<string, unknown> | undefined {
  return entry.reply?.ok ? entry.reply.result as Record<string, unknown> : undefined;
}

/** The refusal or the failure that the Agent received, when there is one. */
function refusal(entry: RemoteAgentLogEntry): string {
  return entry.reply && !entry.reply.ok ? `<p class="log-refusal">${escapeHtml(entry.reply.message)}</p>` : "";
}

function note(value: unknown): string {
  return typeof value === "string" && value ? `<p class="hint">${escapeHtml(value)}</p>` : "";
}

function bashDetail(entry: RemoteAgentLogEntry): string {
  const out = result(entry);
  const stdout = typeof out?.stdout === "string" ? escapeHtml(out.stdout) : "";
  const stderr = typeof out?.stderr === "string" && out.stderr ? `<span class="log-err">${escapeHtml(out.stderr)}</span>` : "";
  const waiting = entry.state === "running" ? `<span class="log-dim">執行中…</span>` : entry.state === "waiting" ? `<span class="log-dim">等待你確認…</span>` : "";
  const duration = entry.endedAt !== undefined && out ? `<p class="hint">花了 ${((entry.endedAt - entry.startedAt) / 1000).toFixed(1)} 秒・${entry.secret ? "指令碰到機密檔案，不顯示輸出。Agent 有收到輸出" : "Agent 收到的就是這些輸出"}</p>` : "";
  return `${pre(`<span class="log-cmd">${escapeHtml(entry.target)}</span>\n${stdout}${stderr}${waiting}`)}${duration}${note(out?.note)}${refusal(entry)}`;
}

function readDetail(entry: RemoteAgentLogEntry): string {
  const out = result(entry);
  if (typeof out?.content !== "string") return refusal(entry);
  const lines = out.content.replace(/\r\n/g, "\n").split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return `${pre(lines.map((line, index) => `<span class="log-ln">${index + 1}</span>${escapeHtml(line)}`).join("\n"))}<p class="hint">Agent 讀到的內容</p>${note(out.note)}`;
}

function marked(lines: string[]): string {
  return lines.map(line => {
    const tone = line.startsWith("+") ? "log-add" : line.startsWith("-") ? "log-del" : "log-dim";
    return `<span class="${tone}">${escapeHtml(line)}</span>`;
  }).join("\n");
}

function writeDetail(entry: RemoteAgentLogEntry): string {
  if (entry.secret) return `<p class="hint">${SECRET_CONTENT_HIDDEN}</p>${refusal(entry)}`;
  const written = entry.written;
  if (!written) return refusal(entry);
  const plus = (text: string) => text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n").map(line => `+${line}`);
  const body = written.created ? plus(written.content)
    : written.before !== undefined ? lineChanges(written.before, written.content).split("\n")
    : ["（原本不是文字檔，整個檔案換成下面的內容）", ...plus(written.content)];
  const label = written.created ? "新檔案的內容" : "修改的行（- 刪掉，+ 加上）";
  return `<p class="hint">${label}</p>${pre(marked(body))}${refusal(entry)}`;
}

function imageDetail(entry: RemoteAgentLogEntry): string {
  const out = result(entry);
  const saved = typeof out?.path === "string" ? out.path : undefined;
  if (!saved) return `${refusal(entry)}<p class="hint">這張圖片由 generate_image 產生。</p>`;
  return `<img class="log-image" data-log-image src="/remote-agent-image?path=${encodeURIComponent(saved)}" alt="${escapeHtml(saved)}">`
    + `<p class="hint" data-log-image-missing hidden>檔案已經不在了</p>`
    + `<p class="hint">這張圖片由 generate_image 產生，頁面從磁碟讀取。</p>`;
}

function listDetail(entry: RemoteAgentLogEntry): string {
  const out = result(entry);
  if (!Array.isArray(out?.entries)) return refusal(entry);
  const items = (out.entries as Array<{ name?: unknown; type?: unknown }>).map(item => `${String(item.name)}${item.type === "folder" ? "/" : ""}`);
  return `${pre(escapeHtml(items.join("\n") || "（空的資料夾）"))}${out.truncated ? `<p class="hint">項目太多，只回傳前 ${items.length} 個。</p>` : ""}`;
}

function statusDetail(entry: RemoteAgentLogEntry): string {
  const out = result(entry);
  if (!out) return refusal(entry);
  const shell = out.shell as { name?: string; available?: boolean; path?: string } | undefined;
  const rows: Array<[string, string]> = [
    ["作業系統", String(out.os ?? "")],
    ["Shell", shell ? `${shell.name ?? ""}${shell.available ? shell.path ? `（${shell.path}）` : "" : "（找不到）"}` : ""],
    ["專案資料夾", typeof out.project_folder === "string" ? out.project_folder : "還沒選"],
    ["Python", typeof out.python === "string" ? out.python : "找不到"],
  ];
  if (Array.isArray(out.entries)) rows.push(["最上層項目", `${out.entries.length} 個`]);
  const dl = `<dl class="log-kv">${rows.map(([key, value]) => `<dt>${escapeHtml(key)}</dt><dd>${escapeHtml(value)}</dd>`).join("")}</dl>`;
  return `${dl}${note(out.project_folder_note)}`;
}

/** The list that VCStage answered: the Chinese and English name of each tool, and why a tool does not work. */
function myToolsDetail(entry: RemoteAgentLogEntry): string {
  const out = result(entry);
  if (!out) return refusal(entry);
  const tools = Array.isArray(out.tools) ? out.tools as Array<Record<string, unknown>> : [];
  const lines = tools.map(tool => {
    const name = myToolName(String(tool.title), String(tool.tool_name));
    return tool.usable === false ? `${name}（不能用：${String(tool.file)} 第 ${String(tool.line)} 行，${String(tool.reason)}）` : name;
  });
  return `${lines.length > 0 ? pre(escapeHtml(lines.join("\n"))) : ""}${note(out.message)}`;
}

/** The values of the call, and what VCStage answered: the return value of the tool, or why it failed. */
function myToolDetail(entry: RemoteAgentLogEntry): string {
  const out = result(entry);
  const values = entry.values ? `<p class="hint">填入的值</p>${pre(escapeHtml(entry.values))}` : "";
  if (!out) return `${values}${refusal(entry)}`;
  if (entry.secret) return `${values}<p class="hint">結果裡有機密內容，不顯示結果。Agent 有收到結果</p>`;
  if (out.ok === false) return `${values}<p class="log-refusal">${escapeHtml(String(out.message ?? "工具失敗。"))}</p>`;
  const returned = typeof out.result === "string" ? out.result : JSON.stringify(out.result ?? null, null, 2);
  return `${values}<p class="hint">工具的結果</p>${pre(escapeHtml(returned))}`;
}

function toolDetail(entry: RemoteAgentLogEntry): string {
  switch (entry.tool) {
    case "bash": return bashDetail(entry);
    case "read_file": return readDetail(entry);
    case "write_file": return writeDetail(entry);
    case "save_image": return imageDetail(entry);
    case "list_files": return listDetail(entry);
    case "local_status": return statusDetail(entry);
    case "list_my_tools": return myToolsDetail(entry);
    case "use_my_tool": return myToolDetail(entry);
    default: return refusal(entry);
  }
}

/** The details of one entry: the input, the result that the Agent received, and how it was approved. */
export function logDetailBlock(entry: RemoteAgentLogEntry | undefined): string {
  if (!entry) return `<section class="tile log-detail" data-log-detail data-entry-id="" data-entry-key=""><p class="hint">點左邊的一筆紀錄，這裡會顯示詳細內容。</p></section>`;
  const stop = entry.tool === "bash" && entry.state === "running"
    ? `<form method="post" action="/remote-agent-log-stop"><input type="hidden" name="id" value="${escapeHtml(entry.id)}"><button type="submit" class="remote-agent-log-stop">停止</button></form>`
    : "";
  const targetName = entry.tool === "bash" ? "指令" : entry.tool === "use_my_tool" ? "我的工具" : "路徑";
  const facts = `<dl class="log-kv"><dt>工具</dt><dd>${escapeHtml(entry.tool === "save_image" ? "save_image（由 generate_image 送來）" : entry.tool)}</dd>`
    + (entry.tool === "local_status" || entry.tool === "list_my_tools" ? "" : `<dt>${targetName}</dt><dd>${escapeHtml(entry.target || "—")}</dd>`)
    + `<dt>時間</dt><dd>${escapeHtml(time(entry.startedAt))}</dd></dl>`;
  return `<section class="tile log-detail" data-log-detail data-entry-id="${escapeHtml(entry.id)}" data-entry-key="${escapeHtml(entryKey(entry))}">`
    + `<h3>${escapeHtml(toolLabel(entry.tool))}<span class="log-detail-tags">${outsideTag(entry)}${approvalTag(entry)}${badge(entry)}${stop}</span></h3>`
    + `${facts}${toolDetail(entry)}</section>`;
}

/** The list and the details, side by side. The details show the newest entry first. */
export function remoteAgentLogBlock(log: RemoteAgentLogView): string {
  return `<div class="log-head"><h3>遠端 Agent 紀錄</h3></div>${logFiltersBlock(log)}`
    + `<div class="log-split" data-log-split>${logListBlock(log)}${logDetailBlock(log.entries[0])}</div>`;
}

/** The answer of GET /remote-agent-log-entry?id=...: the details of one entry, or 404 when it is not in the log. */
export function logEntryResponse(log: RemoteAgentLogView | undefined, id: string): { status: number; body: { id: string; key: string; html: string } | { error: string } } {
  const entry = log?.entries.find(item => item.id === id);
  return entry ? { status: 200, body: { id, key: entryKey(entry), html: logDetailBlock(entry) } } : { status: 404, body: { error: "這筆紀錄已經不在了。" } };
}

// The page picks an entry and keeps it after each redraw; until the student picks one, the newest is shown.
// The page also keeps the chosen filter chip. A redraw of the list (the status poll, a page action) goes
// through keepRemoteAgentLogPlace: when the student scrolled down, the row at the top of the view stays in
// its place, and a notice at the top of the list counts the new entries.
export const remoteAgentLogScript = `
  var pickedLogEntry = null;
  var logFilter = "all";
  var seenLogSeq = 0;
  var LOG_AT_TOP = 8;
  function logSeq(row) {
    var match = /(\\d+)$/.exec(row.getAttribute("data-log-entry") || "");
    return match ? Number(match[1]) : 0;
  }
  function logRows(list) { return Array.from(list.querySelectorAll("[data-log-entry]")); }
  function newestLogSeq(list) { return logRows(list).reduce(function (newest, row) { return Math.max(newest, logSeq(row)); }, 0); }
  function applyLogFilter() {
    var filters = document.querySelector("[data-log-filters]");
    if (filters) filters.querySelectorAll("[data-log-filter]").forEach(function (chip) {
      chip.setAttribute("aria-pressed", String(chip.getAttribute("data-log-filter") === logFilter));
    });
    var list = document.querySelector("[data-log-list]");
    if (!list) return;
    var rows = logRows(list);
    var shown = 0;
    rows.forEach(function (row) {
      var match = (row.getAttribute("data-log-filters") || "").split(" ").indexOf(logFilter) >= 0;
      row.hidden = !match;
      if (match) shown++;
    });
    var none = list.querySelector("[data-log-none]");
    if (none) none.hidden = !(rows.length > 0 && shown === 0);
  }
  function showNewLogNotice(list) {
    var old = list.querySelector("[data-log-new]");
    if (old) old.remove();
    var count = logRows(list).filter(function (row) { return !row.hidden && logSeq(row) > seenLogSeq; }).length;
    if (count) list.insertAdjacentHTML("afterbegin", '<button type="button" class="log-new" data-log-new>↑ ' + count + ' 筆新的動作</button>');
  }
  function seeAllLogEntries(list) {
    seenLogSeq = Math.max(seenLogSeq, newestLogSeq(list));
    var notice = list.querySelector("[data-log-new]");
    if (notice) notice.remove();
  }
  // The list and the details fill the window to its bottom, so the page itself does not get longer.
  function fitRemoteAgentLog() {
    var split = document.querySelector("[data-log-split]");
    if (!split) return;
    var top = split.getBoundingClientRect().top + window.scrollY;
    split.style.setProperty("--log-height", Math.max(320, window.innerHeight - top - 16) + "px");
  }
  function keepRemoteAgentLogPlace(redraw) {
    var list = document.querySelector("[data-log-list]");
    var anchor = null;
    if (list && list.scrollTop > LOG_AT_TOP) {
      var top = logRows(list).find(function (row) { return !row.hidden && row.offsetTop + row.offsetHeight > list.scrollTop; });
      if (top) anchor = { id: top.getAttribute("data-log-entry"), delta: top.offsetTop - list.scrollTop };
    }
    redraw();
    applyLogFilter();
    var next = document.querySelector("[data-log-list]");
    if (next) {
      if (!anchor) seenLogSeq = Math.max(seenLogSeq, newestLogSeq(next));
      showNewLogNotice(next);
      var same = anchor && logRows(next).find(function (row) { return row.getAttribute("data-log-entry") === anchor.id; });
      if (same) next.scrollTop = same.offsetTop - anchor.delta;
    }
    fitRemoteAgentLog();
    refreshRemoteAgentLog();
  }
  function replaceRemoteAgentLog(log) {
    keepRemoteAgentLogPlace(function () {
      var list = document.querySelector("[data-log-list]");
      if (list) list.outerHTML = log.html;
      var filters = document.querySelector("[data-log-filters]");
      if (filters && log.filters) filters.outerHTML = log.filters;
    });
  }
  async function loadLogDetail(id) {
    try {
      var response = await fetch("/remote-agent-log-entry?id=" + encodeURIComponent(id), { cache: "no-store" });
      if (!response.ok) return;
      var answer = await response.json();
      var detail = document.querySelector("[data-log-detail]");
      if (detail && answer.id === currentLogEntry()) detail.outerHTML = answer.html;
    } catch (error) {}
  }
  function currentLogEntry() {
    var list = document.querySelector("[data-log-list]");
    if (!list) return null;
    var rows = logRows(list).filter(function (row) { return !row.hidden; });
    var picked = rows.find(function (row) { return row.getAttribute("data-log-entry") === pickedLogEntry; });
    var shown = picked || rows[0];
    return shown ? shown.getAttribute("data-log-entry") : null;
  }
  function refreshRemoteAgentLog() {
    var list = document.querySelector("[data-log-list]");
    if (!list) return;
    var id = currentLogEntry();
    var key = "";
    list.querySelectorAll("[data-log-entry]").forEach(function (row) {
      var chosen = row.getAttribute("data-log-entry") === id;
      row.setAttribute("aria-selected", String(chosen));
      if (chosen) key = row.getAttribute("data-entry-key") || "";
    });
    var detail = document.querySelector("[data-log-detail]");
    if (id && detail && detail.getAttribute("data-entry-key") !== key) loadLogDetail(id);
  }
  document.addEventListener("click", function (event) {
    var target = event.target && event.target.closest ? event.target : null;
    if (!target) return;
    var list = document.querySelector("[data-log-list]");
    var chip = target.closest("[data-log-filter]");
    if (chip && list) {
      logFilter = chip.getAttribute("data-log-filter") || "all";
      applyLogFilter();
      list.scrollTop = 0;
      seeAllLogEntries(list);
      refreshRemoteAgentLog();
      return;
    }
    if (target.closest("[data-log-new]") && list) {
      list.scrollTo({ top: 0, behavior: "smooth" });
      seeAllLogEntries(list);
      return;
    }
    var row = target.closest("[data-log-entry]");
    if (!row) return;
    pickedLogEntry = row.getAttribute("data-log-entry");
    refreshRemoteAgentLog();
  });
  // The student is back at the top of the list: every entry is seen. A list that a redraw replaced
  // can report scrollTop 0 late; that is not the student back at the top.
  document.addEventListener("scroll", function (event) {
    var list = event.target;
    if (!list || !list.matches || !list.matches("[data-log-list]")) return;
    if (!list.isConnected || list.scrollTop > LOG_AT_TOP) return;
    seeAllLogEntries(list);
  }, true);
  window.addEventListener("resize", fitRemoteAgentLog);
  (function () {
    var list = document.querySelector("[data-log-list]");
    if (list) seenLogSeq = newestLogSeq(list);
    fitRemoteAgentLog();
  })();
  // A saved image that was moved or deleted: say so instead of a broken image.
  document.addEventListener("error", function (event) {
    var image = event.target;
    if (!image || !image.matches || !image.matches("img[data-log-image]")) return;
    image.hidden = true;
    var missing = image.parentNode && image.parentNode.querySelector("[data-log-image-missing]");
    if (missing) missing.hidden = false;
  }, true);
`;

export const REMOTE_AGENT_LOG_STYLES = `
    .log-head { display: flex; align-items: baseline; gap: 12px; margin-top: 4px; }
    .log-filters { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
    .log-filters-space { flex: 1; }
    main button.log-filter { min-height: 0; padding: 4px 12px; border-radius: 999px; border: 1px solid var(--line); background: transparent; color: var(--muted); font: inherit; font-size: 12.5px; cursor: pointer; }
    main button.log-filter[aria-pressed="true"] { background: var(--text); color: var(--bg); border-color: transparent; }
    main button.log-filter.has-attention:not([aria-pressed="true"]) { color: light-dark(#c0362c, #ff7b72); border-color: color-mix(in srgb, light-dark(#c0362c, #ff7b72) 40%, transparent); }
    .log-filter-count { opacity: .6; margin-left: 4px; font-variant-numeric: tabular-nums; }
    main button.log-new { position: sticky; top: 4px; z-index: 2; align-self: center; flex-shrink: 0; min-height: 0; margin: 0 auto 6px; padding: 5px 14px; border: 0; border-radius: 999px; background: var(--accent); color: var(--on-accent, #fff); font: inherit; font-size: 12.5px; font-weight: 600; cursor: pointer; box-shadow: 0 4px 14px rgba(0,0,0,.3); }
    .log-head h3 { margin: 0; font-size: 15px; }
    .log-split { display: grid; grid-template-columns: minmax(0, 5fr) minmax(0, 6fr); gap: 12px; align-items: start; --log-ok: light-dark(#0a7d5c, #4ecb9d); --log-err: light-dark(#c0362c, #ff7b72); --log-warn: light-dark(#9a4a08, #fbbf24); --log-term: light-dark(#f6f7f9, #121214); --log-mono: Consolas, "Cascadia Mono", monospace; }
    .remote-main .log-list { position: relative; padding: 6px; gap: 0; height: var(--log-height, 40rem); min-height: 320px; box-sizing: border-box; overflow: auto; }
    .remote-main .log-list > * { flex-shrink: 0; }
    .log-empty { padding: 10px; margin: 0; }
    main button.log-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 2px 10px; align-items: center; width: 100%; min-height: 0; padding: 8px 10px; border: 0; border-radius: 8px; background: transparent; color: var(--text); text-align: left; font: inherit; cursor: pointer; }
    main button.log-row:hover { background: var(--modes); }
    main button.log-row[aria-selected="true"] { background: color-mix(in srgb, var(--accent) 16%, transparent); }
    .log-name { font-size: 13px; font-weight: 600; }
    .log-right { display: flex; gap: 8px; align-items: center; font-size: 12px; color: var(--muted); font-variant-numeric: tabular-nums; }
    .log-target { grid-column: 1 / 3; font-family: var(--log-mono); font-size: 12px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .log-badge { display: inline-flex; align-items: center; padding: 1px 8px; border-radius: 999px; font-size: 12px; font-weight: 600; white-space: nowrap; background: var(--modes); color: var(--muted); }
    .log-badge.ok { color: var(--log-ok); background: color-mix(in srgb, var(--log-ok) 13%, transparent); }
    .log-approval.auto { color: light-dark(#7c3aed, #a78bfa); border-color: color-mix(in srgb, light-dark(#7c3aed, #a78bfa) 45%, transparent); }
    .log-badge.err { color: var(--log-err); background: color-mix(in srgb, var(--log-err) 13%, transparent); }
    .log-badge.warn { color: var(--log-warn); background: color-mix(in srgb, var(--log-warn) 14%, transparent); }
    .log-badge.run { color: var(--accent); background: color-mix(in srgb, var(--accent) 15%, transparent); }
    .log-outside { font-size: 11px; color: var(--log-warn); border: 1px solid color-mix(in srgb, var(--log-warn) 45%, transparent); border-radius: 4px; padding: 0 5px; white-space: nowrap; }
    .log-approval { font-size: 11px; color: var(--muted); border: 1px solid var(--line); border-radius: 4px; padding: 0 5px; white-space: nowrap; }
    .remote-main .log-detail { max-height: var(--log-height, 40rem); min-height: 0; box-sizing: border-box; overflow: auto; }
    .log-detail h3 { margin: 0; font-size: 16px; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .log-detail-tags { margin-left: auto; display: flex; gap: 6px; align-items: center; }
    .log-detail form { display: inline; }
    main button.remote-agent-log-stop { min-height: 0; padding: 2px 10px; }
    .log-kv { display: grid; grid-template-columns: max-content 1fr; gap: 2px 14px; margin: 0; font-size: 13px; }
    .log-kv dt { color: var(--muted); }
    .log-kv dd { margin: 0; font-family: var(--log-mono); font-size: 12.5px; overflow-wrap: anywhere; }
    .log-term { margin: 0; padding: 10px 12px; border-radius: 8px; background: var(--log-term); border: 1px solid var(--line); font-family: var(--log-mono); font-size: 12.5px; line-height: 1.55; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 22rem; overflow: auto; }
    .log-cmd { font-weight: 600; }
    .log-cmd::before { content: "$ "; color: var(--accent); }
    .log-err, .log-del { color: var(--log-err); }
    .log-add { color: var(--log-ok); }
    .log-dim { color: var(--muted); }
    .log-ln { display: inline-block; width: 2.6em; margin-right: 10px; text-align: right; color: var(--muted); user-select: none; }
    .log-refusal { margin: 0; font-size: 13px; color: var(--log-warn); }
    .log-image { display: block; max-width: 100%; max-height: 24rem; border-radius: 8px; border: 1px solid var(--line); }
    @media (max-width: 900px) { .log-split { grid-template-columns: 1fr; } }`;
