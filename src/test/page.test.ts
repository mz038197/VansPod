import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ClassroomAppView } from "../classroomApp";
import { environmentStageText, environmentStatus, modelStatus, remoteAgentLogEntryResponse, renderInspectorPage, renderPage, renderRemoteAgentPage } from "../page";
import { APPROVAL_METHOD_LABELS, type RemoteAgentLogEntry } from "../remoteAgentLog";
import { environmentProgressScript } from "../environmentProgress";
import { patrolKeyframes } from "../connectionMascot";
import { approvalFullScript, modelStatusScript } from "../modelStatus";
import { remoteAgentLogScript } from "../remoteAgentLogView";
import vm from "node:vm";
import { settingsActionsScript } from "../settingsActions";
import { connectionMascotScript } from "../connectionMascot";
import { createPromptCapture } from "../promptCapture";
import { inspectorBody } from "../inspectorView";

const KEY = "vcr_sk_nick";

function view(extra?: Partial<ClassroomAppView>): ClassroomAppView {
  return {
    connected: true,
    detail: "Classroom API Key 已設定。",
    canCopyKey: true,
    installAvailable: false,
    commandRunning: false,
    mode: "native",
    tools: [
      { id: "uv", label: "uv", readiness: "missing", selected: false },
      { id: "git", label: "git", readiness: "missing", selected: false },
      { id: "node", label: "Node.js", readiness: "missing", selected: false },
      { id: "pwsh", label: "PowerShell 7", readiness: "missing", selected: false },
    ],
    environmentInstalling: false,
    ...extra,
  };
}

/** The page markup only: the styles and scripts also name the classes. */
function mainOf(html: string): string {
  return html.match(/<main>[\s\S]*?<\/main>/)?.[0] ?? "";
}

it("renders independent adapter choices with Responses defaults and Claude Messages", () => {
  const html = renderPage(view());
  const forms = [...html.matchAll(/<form[^>]*action="\/adapter"[\s\S]*?<\/form>/g)].map(match => match[0]);
  assert.equal(forms.length, 3);
  assert.match(forms[0], /value="codex"/); assert.match(forms[1], /value="claude"/); assert.match(forms[2], /value="vscode"/);
  assert.match(forms[0], /value="responses" selected/); assert.match(forms[1], /value="responses" selected/); assert.match(forms[2], /value="responses" selected/);
  assert.doesNotMatch(forms[0], /value="messages"/); assert.match(forms[1], /value="messages"/); assert.doesNotMatch(forms[2], /value="messages"/);
  assert.match(settingsActionsScript, /form\[action="\/adapter"\]/);
});

describe("VansPod page", () => {
  it("lists VS Code with its icon after the existing tools", () => {
    const tools = [...view().tools, { id: "vscode" as const, label: "VS Code", readiness: "missing" as const, selected: true }];
    const html = renderPage(view({ tools }));
    const row = html.match(/<label class="tool"><input type="checkbox" name="tool" value="vscode"[^]*?<\/label>/)?.[0] ?? "";
    assert.match(row, /<svg[^]*?<\/svg><span[^>]*>VS Code<\/span>/);
    assert.ok(html.indexOf('name="tool" value="pwsh"') < html.indexOf('name="tool" value="vscode"'));
  });

  it("lets the mascot announce a copied Classroom API Key without exposing the key", () => {
    const notice = "已複製 Classroom API Key。請勿分享給不信任的人。";
    const html = renderPage(view({ connectionNotice: notice, notice }));
    const card = html.match(/<section[^>]*data-setting="連線"[\s\S]*?<\/section>/)?.[0] ?? "";
    assert.match(card, /mascot-speaking/);
    assert.match(card, /複製好了！API Key 不是群組伴手禮，別發給不信任的人喔。/);
    assert.match(card, /role="status"/);
    assert.match(card, /aria-label="收起法鬥台詞"/);
    assert.doesNotMatch(card, /已複製 Classroom API Key。/);
    assert.equal(html.includes(KEY), false);
  });

  it("shows a Connection Gate with one 連線 button and no model card before the student connects", () => {
    const html = renderPage(view({ connected: false, canCopyKey: false, detail: "" }));
    const gate = html.match(/<section[^>]*data-setting="連線"[\s\S]*?<\/section>/)?.[0] ?? "";
    assert.match(gate, /class="tile settings-card connection-gate"/);
    assert.match(gate, /<img class="connection-gate-mascot" src="\/fadou-superhero.png" alt="">/);
    assert.match(gate, /先連線課堂/);
    assert.match(gate, /<ol class="connection-steps">[\s\S]*邀請碼[\s\S]*暱稱[\s\S]*Google[\s\S]*<\/ol>/);
    assert.doesNotMatch(gate, /<input|<select|<textarea/);
    assert.equal(gate.match(/type="submit"/g)?.length, 1, "only the 連線 button submits");
    assert.match(gate, /<form method="post" action="\/connect"><button type="submit" class="go">連線<\/button><\/form>/);
    assert.doesNotMatch(gate, /connection-mascot/, "the gate shows the still picture, not the walking 法鬥超人");
    assert.doesNotMatch(mainOf(html), /data-setting="模型"/);
    assert.match(html, /<header class="page-head connection-head"><div><h2>教室設定<\/h2><p>[^<]*<\/p><\/div><span class="connection-pill">未連線<\/span><\/header>/);
  });

  it("disables 連線 while a command runs", () => {
    const html = renderPage(view({ connected: false, canCopyKey: false, detail: "", commandRunning: true }));
    assert.match(html, /<button type="submit" class="go" disabled>連線<\/button>/);
  });

  it("shows 請在瀏覽器完成登入 and a 取消 button while VansPod waits for the browser", () => {
    const html = renderPage(view({ connected: false, canCopyKey: false, detail: "", connecting: true }));
    const gate = html.match(/<section[^>]*data-setting="連線"[\s\S]*?<\/section>/)?.[0] ?? "";
    assert.match(gate, /class="connection-spinner"/);
    assert.match(gate, /role="status"[^>]*>請在瀏覽器完成登入/);
    assert.match(gate, /<form method="post" action="\/connect-cancel"><button type="submit" class="quiet">取消<\/button><\/form>/);
    assert.doesNotMatch(gate, />連線<\/button>/);
    assert.doesNotMatch(gate, /connection-steps/);
    assert.match(html, /<span class="connection-pill">登入中…<\/span>/);
  });

  it("keeps the restart reminder in the Connection Gate after the student clears the connection", () => {
    const html = renderPage(view({ connected: false, canCopyKey: false, detail: "", modelRestart: ["vscode"] }));
    const gate = html.match(/<section[^>]*data-setting="連線"[\s\S]*?<\/section>/)?.[0] ?? "";
    assert.match(gate, /class="model-update"[^>]*data-restart-clients="vscode"/);
    assert.ok(gate.indexOf('class="model-update"') < gate.indexOf('class="settings-actions"'));
  });

  it("shows the model card below the Connection Gate when a Client Route needs attention, so the student can retry", () => {
    const route = (id: "codex" | "claudeCode" | "vsCodeChat", health: "green" | "red") =>
      ({ id, mode: "native" as const, adapter: "responses" as const, health, restart: "ready" as const });
    const disconnected = { connected: false, canCopyKey: false, detail: "", modelRestart: ["claude" as const] };
    const red = renderPage(view({ ...disconnected, clientRoutes: { codex: route("codex", "green"), claudeCode: route("claudeCode", "red"), vsCodeChat: route("vsCodeChat", "green") } }));
    const main = mainOf(red);
    assert.match(main, /connection-gate/);
    assert.match(main, /data-setting="模型"/);
    assert.match(main, /<form method="post" action="\/reload">/);
    assert.equal(main.split('class="model-update"').length - 1, 1, "the restart reminder shows once, in the model card");
    assert.ok(main.indexOf('class="model-update"') > main.indexOf('data-setting="模型"'));

    const notice = renderPage(view({ connected: false, canCopyKey: false, detail: "", adapterNotice: "無法儲存 adapter 選擇，已保留原本設定。" }));
    assert.match(mainOf(notice), /data-setting="模型"/);

    const healthy = renderPage(view({ ...disconnected, clientRoutes: { codex: route("codex", "green"), claudeCode: route("claudeCode", "green"), vsCodeChat: route("vsCodeChat", "green") } }));
    assert.doesNotMatch(mainOf(healthy), /data-setting="模型"/);
  });

  it("shows the login method beside the student's name once connected, and no status pill", () => {
    for (const [loginMethod, label] of [["google", "Google 登入"], ["nickname", "暱稱登入"]] as const) {
      const html = renderPage(view({ courseTitle: "Python", sessionTitle: "第一堂", displayName: "Jeff", loginMethod }));
      const card = html.match(/<section[^>]*data-setting="連線"[\s\S]*?<\/section>/)?.[0] ?? "";
      assert.ok(card.includes(`<span>Jeff</span><span class="login-method">${label}</span></p>`));
      assert.match(mainOf(html), /data-setting="模型"/);
      assert.doesNotMatch(mainOf(html), /connection-pill|connection-gate/);
    }
  });

  it("links to the Authorization Page while it waits, in case the browser did not open", () => {
    const authorizeUrl = "https://router.test/oauth/authorize?client_id=vanspod&state=a&scope=openid+student+key";
    const html = renderPage(view({ connected: false, canCopyKey: false, detail: "", connecting: true, authorizeUrl }));
    const card = html.match(/<section[^>]*data-setting="連線"[\s\S]*?<\/section>/)?.[0] ?? "";
    assert.match(card, /<a href="https:\/\/router\.test\/oauth\/authorize\?client_id=vanspod&amp;state=a&amp;scope=openid\+student\+key"[^>]*>如果瀏覽器沒有打開，請點這裡<\/a>/);
  });

  it("keeps Copy and Clear and still links to the Authorization Page while a connected student connects again", () => {
    const authorizeUrl = "https://router.test/oauth/authorize?state=b";
    const html = renderPage(view({ connected: true, canCopyKey: true, connecting: true, authorizeUrl }));
    const card = html.match(/<section[^>]*data-setting="連線"[\s\S]*?<\/section>/)?.[0] ?? "";
    assert.match(card, /複製 Classroom API Key/);
    assert.match(card, /<a href="https:\/\/router\.test\/oauth\/authorize\?state=b"[^>]*>如果瀏覽器沒有打開，請點這裡<\/a>/);
  });

  it("reloads the page from the status poll when the wait for the browser ends: callback, cancel or timeout", async () => {
    const waiting = view({ connected: false, canCopyKey: false, detail: "", connecting: true });
    const shownKey = renderPage(waiting).match(/data-connection-key="([^"]*)"/)?.[1];
    assert.ok(shownKey !== undefined, "the page marks the connection state it shows");
    const marker = { getAttribute: (name: string) => name === "data-connection-key" ? shownKey : null };
    let next: unknown = modelStatus(waiting);
    let reloads = 0;
    let tick!: () => Promise<void>;
    vm.runInNewContext(modelStatusScript, {
      settingsBusy: false,
      setTimeout(callback: typeof tick) { tick = callback; },
      location: { reload() { reloads += 1; } },
      document: { hidden: false, querySelectorAll: () => [], querySelector: (selector: string) => selector === "[data-connection-key]" ? marker : null },
      fetch: async () => ({ ok: true, json: async () => next }),
    });
    await tick();
    assert.equal(reloads, 0, "no reload while the state stays the same");
    const ends = [
      view({ classLabel: "Python 入門 · 第一堂" }),
      view({ connected: false, canCopyKey: false, detail: "", connectionError: "連線已取消" }),
      view({ connected: false, canCopyKey: false, detail: "" }),
    ];
    for (const ended of ends) {
      reloads = 0;
      next = modelStatus(ended);
      await tick();
      assert.equal(reloads, 1);
    }
  });

  it("shows the real connection error safely inside the Connection Gate", () => {
    const error = '連線失敗，請確認邀請碼。<script>alert("oops")</script>';
    const html = renderPage(view({
      connected: false, canCopyKey: false, detail: "", connectionError: error,
    }));
    const gate = html.match(/<section[^>]*data-setting="連線"[\s\S]*?<\/section>/)?.[0] ?? "";
    assert.match(gate, /class="connection-error" role="alert"/);
    assert.equal(gate.split('連線失敗，請確認邀請碼。').length - 1, 1);
    assert.match(gate, /&lt;script&gt;alert\(&quot;oops&quot;\)&lt;\/script&gt;/);
    assert.doesNotMatch(gate, /<script>/);
    assert.ok(gate.indexOf('class="connection-error"') < gate.indexOf('class="settings-actions"'));
  });

  it("shows independent switches, subtle detection lights, gated adapters and the escaped classroom list", () => {
    const html = renderPage(view({
      clientModes: { codex: "native", claude: "classroom" },
      detectedClients: { codex: true, claude: false },
      allowedModels: ["lesson-one", "lesson<&two"],
    }));
    const adapters = [...html.matchAll(/<form[^>]*action="\/adapter"[\s\S]*?<\/form>/g)].map(item => item[0]);
    assert.doesNotMatch(adapters[0], /<select[^>]*disabled/);
    assert.match(adapters[1], /<select[^>]*disabled/);
    assert.match(html, /class="client-light detected"[^>]*title="Codex 已偵測"/);
    assert.match(html, /class="client-light"[^>]*title="Claude Code CLI 未偵測"/);
    assert.equal((html.match(/<form[^>]*action="\/switch"/g) ?? []).length, 3);
    assert.match(html, /<li>lesson&lt;&amp;two<\/li>/);
  });
  it("shows red Codex health and disables its Classroom controls", () => {
    const html = renderPage(view({
      connected: true,
      allowedModels: ["lesson-one"],
      detectedClients: { codex: true, claude: false },
      clientRoutes: {
        codex: { id: "codex", mode: "native", adapter: "responses", health: "red", restart: "ready" },
        claudeCode: { id: "claudeCode", mode: "native", adapter: "responses", health: "gray", restart: "ready" },
        vsCodeChat: { id: "vsCodeChat", mode: "native", adapter: "responses", health: "gray", restart: "ready" },
      },
    }));
    const codexSwitch = html.match(/<form class="modes client-modes"[^>]*>[\s\S]*?<\/form>/)?.[0] ?? "";
    const codexAdapter = html.match(/<form class="adapter-row"[^>]*>[\s\S]*?<\/form>/)?.[0] ?? "";
    assert.match(html, /class="client-light health-red"[^>]*title="Codex 入口失敗"/);
    assert.match(codexSwitch, /value="classroom"[^>]*disabled/);
    assert.match(codexAdapter, /<select[^>]*disabled/);
  });
  it("keeps all connection feedback inside the connection card above its actions, without duplicates", () => {
    const messages = [
      { connected: true, canCopyKey: true, notice: "已複製 Classroom API Key。請勿分享給不信任的人。" },
      { connected: true, canCopyKey: true, notice: "無法複製 Classroom API Key。請重新連線後再試。" },
      { connected: true, canCopyKey: true, notice: "無法清除課堂連線。已保留原本連線。" },
      { connected: false, canCopyKey: false, notice: "無法安全保存原有課堂連線。" },
    ];
    for (const state of messages) {
      const html = renderPage(view({ ...state, connectionNotice: state.notice }));
      const card = html.match(/<section[^>]*data-setting="連線"[\s\S]*?<\/section>/)?.[0] ?? "";
      const expected = state.notice === "已複製 Classroom API Key。請勿分享給不信任的人。"
        ? "複製好了！API Key 不是群組伴手禮，別發給不信任的人喔。" : state.notice;
      assert.ok(card.includes(expected));
      assert.ok(card.indexOf('class="connection-feedback"') < card.indexOf('class="settings-actions"'));
      assert.equal(html.split(expected).length - 1, 1);
      assert.equal(html.includes(`<p class="notice">${state.notice}</p>`), false);
    }
    for (const state of [
      { connectionError: "連線失敗，請再試一次。", detail: "" },
      { detail: "課堂連線無法解密。請重新連線。" },
    ]) {
      const html = renderPage(view({ connected: false, canCopyKey: false, ...state }));
      const card = html.match(/<section[^>]*data-setting="連線"[\s\S]*?<\/section>/)?.[0] ?? "";
      assert.ok(card.includes(state.connectionError || state.detail));
      assert.equal(html.split(state.connectionError || state.detail).length - 1, 1);
    }
  });
  it("submits the selected mode in place and preserves scroll and collapsed sections", async () => {
    let submit!: (event: unknown) => Promise<void>;
    let replaced = false;
    let requestBody = "";
    const button = { disabled: false };
    const oldDetails = [{ open: true }, { open: false }];
    const newDetails = [{ open: false }, { open: true }];
    const main = {
      querySelectorAll(selector: string) { return selector === "button, select" ? [button] : replaced ? newDetails : oldDetails; },
      replaceChildren() { replaced = true; },
    };
    const card = { querySelector: () => null, setAttribute() {}, removeAttribute() {} };
    const form = { action: "/switch", matches: (selector: string) => selector.includes('form[action="/switch"]'), querySelector: () => null, closest: () => card };
    const window = { scrollY: 240, scrollTo({ top }: { top: number }) { this.scrollY = top; } };
    vm.runInNewContext(settingsActionsScript, {
      document: { addEventListener(event: string, handler: typeof submit) { if (event === "submit") submit = handler; }, querySelector: (selector: string) => selector === "main" ? main : null },
      window, installBusy: false, installOpening: false,
      initializeCourseSections() {},
      FormData: class { *[Symbol.iterator]() {} }, URLSearchParams,
      DOMParser: class { parseFromString() { return { querySelector: () => ({ childNodes: [] }) }; } },
      fetch: async (_url: string, options: { body: URLSearchParams }) => {
        requestBody = options.body.toString();
        assert.equal(button.disabled, true);
        return { ok: true, text: async () => "updated page" };
      },
    });
    await submit({ target: form, submitter: { name: "mode", value: "classroom" }, preventDefault() {} });
    assert.equal(requestBody, "mode=classroom");
    assert.equal(replaced, true);
    assert.equal(window.scrollY, 240);
    assert.deepEqual(newDetails.map((detail) => detail.open), [true, false]);
    assert.equal(button.disabled, false);
  });
  it("copies without replacing the page, dimming the copy button, or sending twice", async () => {
    let submit!: (event: unknown) => Promise<void>;
    let replaced = false;
    let fetches = 0;
    let secondSubmit: Promise<void> | undefined;
    let shownSpeech: unknown;
    const copyButton = { disabled: false };
    const otherButton = { disabled: false };
    const speech = {};
    const stage = {
      querySelector: () => null,
      classList: { add() {} },
      prepend(node: unknown) { shownSpeech = node; },
    };
    const card = {
      querySelector: (selector: string) => selector === ".connection-mascot" ? stage : null,
      setAttribute() {}, removeAttribute() {},
    };
    const nextStage = { querySelector: () => speech, classList: { contains: () => true } };
    const nextCard = { querySelector: (selector: string) => selector === ".connection-mascot" ? nextStage : selector === ".connection-copy" ? {} : null };
    const main = { querySelectorAll: () => [copyButton, otherButton], replaceChildren() { replaced = true; } };
    const form = {
      action: "/copy", matches: (selector: string) => selector.includes('form[action="/copy"]'),
      querySelector: () => null, querySelectorAll: () => [copyButton], closest: () => card,
    };
    vm.runInNewContext(connectionMascotScript + settingsActionsScript, {
      document: {
        addEventListener(event: string, handler: typeof submit) { if (event === "submit") submit = handler; },
        querySelector: (selector: string) => selector === "main" ? main : selector === '[data-setting="連線"]' ? card : null,
      },
      installBusy: false, installOpening: false,
      FormData: class { *[Symbol.iterator]() {} }, URLSearchParams,
      DOMParser: class { parseFromString() { return { querySelector: () => ({ querySelector: () => nextCard }) }; } },
      fetch: async () => {
        fetches += 1;
        assert.equal(copyButton.disabled, false);
        assert.equal(otherButton.disabled, false);
        secondSubmit = submit({ target: form, preventDefault() {} });
        return { ok: true, text: async () => "copied page" };
      },
    });
    await submit({ target: form, preventDefault() {} });
    await secondSubmit;
    assert.equal(fetches, 1);
    assert.equal(replaced, false);
    assert.equal(shownSpeech, speech);
    assert.equal(copyButton.disabled, false);
  });

  it("shows the full VS Code restart notice when mustRestart includes vscode", () => {
    const html = renderPage(view({ modelRestart: ["vscode"] }));
    assert.equal(
      html.includes("請完全退出 VS Code 再打開，不要只重載視窗。"),
      true,
    );
    assert.equal(html.includes(KEY), false);
  });

  it("repaints a waiting light and removes its restart reminder without a reload", async () => {
    const routes = (health: "yellow" | "green") => ({
      codex: { id: "codex" as const, mode: "native" as const, adapter: "responses" as const, health: "gray" as const, restart: "ready" as const },
      claudeCode: { id: "claudeCode" as const, mode: "native" as const, adapter: "responses" as const, health: "gray" as const, restart: "ready" as const },
      vsCodeChat: { id: "vsCodeChat" as const, mode: "classroom" as const, adapter: "responses" as const, health, restart: "ready" as const },
    });
    const waiting = view({ clientRoutes: routes("yellow"), modelRestart: ["vscode"] });
    const html = renderPage(waiting);
    assert.match(html, /class="client-light health-yellow"[^>]*data-client-light="vscode"/);
    assert.match(html, /class="model-update"[^>]*data-restart-clients="vscode"/);
    assert.match(modelStatus(waiting).restart, /data-restart-clients="vscode"/);

    const status = modelStatus(view({ clientRoutes: routes("green") }));
    assert.deepEqual(status.lights.vscode, { health: "green", className: "client-light detected", status: "VS Code 可用" });
    assert.equal(status.restart, "");

    const light = {
      className: "client-light health-yellow", title: "VS Code 等待重開", label: "",
      getAttribute: () => "vscode", setAttribute(_name: string, value: string) { this.label = value; },
    };
    let bannerRemoved = false;
    const banner = { getAttribute: () => "vscode", remove() { bannerRemoved = true; } };
    const card = { querySelector: (selector: string) => selector === ".model-update" ? banner : null };
    let tick!: () => Promise<void>;
    vm.runInNewContext(modelStatusScript, {
      settingsBusy: false,
      setTimeout(callback: typeof tick) { tick = callback; },
      document: {
        hidden: false,
        querySelectorAll: () => [light],
        querySelector: (selector: string) => selector === '[data-setting="模型"]' ? card : null,
        createElement: () => ({ innerHTML: "", content: { firstElementChild: null } }),
      },
      fetch: async (url: string) => { assert.equal(url, "/model-status"); return { ok: true, json: async () => status }; },
    });
    await tick();
    assert.equal(light.className, "client-light detected");
    assert.equal(light.title, "VS Code 可用");
    assert.equal(light.label, "VS Code 可用");
    assert.equal(bannerRemoved, true);
  });

  it("removes the restart reminder from the Connection Gate when there is no model card", async () => {
    let bannerRemoved = false;
    const banner = { getAttribute: () => "vscode", remove() { bannerRemoved = true; } };
    const gate = { querySelector: (selector: string) => selector === ".model-update" ? banner : null };
    let tick!: () => Promise<void>;
    vm.runInNewContext(modelStatusScript, {
      settingsBusy: false,
      setTimeout(callback: typeof tick) { tick = callback; },
      document: {
        hidden: false,
        querySelectorAll: () => [],
        querySelector: (selector: string) => selector === '[data-setting="連線"].connection-gate' ? gate : null,
        createElement: () => ({ innerHTML: "", content: { firstElementChild: null } }),
      },
      fetch: async () => ({ ok: true, json: async () => modelStatus(view({ connected: false, canCopyKey: false, detail: "" })) }),
    });
    await tick();
    assert.equal(bannerRemoved, true);
  });

  it("animates only the Client Route that has traffic and stops it when the traffic ends", async () => {
    const html = renderPage(view());
    for (const client of ["codex", "claude", "vscode"]) assert.match(html, new RegExp(`class="client-flow" data-client-flow="${client}"`));
    const flows = ["codex", "claude"].map(client => ({
      flowing: false,
      getAttribute: () => client,
      classList: { toggle(_name: string, on: boolean) { flows.find(flow => flow.getAttribute() === client)!.flowing = on; } },
    }));
    let traffic = { codex: false, claude: true, vscode: false };
    let tick!: () => Promise<void>;
    vm.runInNewContext(modelStatusScript, {
      settingsBusy: false,
      setTimeout(callback: typeof tick) { tick = callback; },
      document: { hidden: false, querySelectorAll: (selector: string) => selector === "[data-client-flow]" ? flows : [], querySelector: () => null },
      fetch: async () => ({ ok: true, json: async () => ({ lights: {}, restart: "", traffic }) }),
    });
    await tick();
    assert.deepEqual(flows.map(flow => flow.flowing), [false, true]);
    traffic = { codex: false, claude: false, vscode: false };
    await tick();
    assert.deepEqual(flows.map(flow => flow.flowing), [false, false]);
  });

  it("omits the VS Code restart notice when vscode is not in mustRestart", () => {
    const html = renderPage(view({ modelRestart: ["codex"] }));
    assert.equal(html.includes("請完全退出 VS Code"), false);
    assert.equal(html.includes(KEY), false);
  });

  it("stacks modules in one column before the wide breakpoint", () => {
    const html = renderPage(view());
    assert.match(
      html,
      /@media \(max-width:\s*40rem\)\s*\{[^}]*grid-template-columns:\s*1fr\s*;/,
    );
  });

  it("uses one appearance button and keeps the key off the page", () => {
    const html = renderPage(view({ mustRestart: ["codex", "claude"] }));
    assert.equal(html.includes('class="model-update"'), false);
    assert.match(html, /VansPod/);
    assert.match(html, /data-appearance-toggle/);
    assert.match(html, /\[data-appearance="light"\]/);
    assert.match(html, /\[data-appearance="dark"\]/);
    assert.equal(html.includes(KEY), false);
  });

  it("serves the sidebar layout as the official page", () => {
    const html = renderPage(view());
    assert.match(html, /class="brand-title">VansPod</);
    assert.match(html, /教室設定/);
    assert.match(html, /<h2>課程安裝<\/h2>/);
    assert.match(html, /<h2>課程片段<\/h2>/);
    assert.equal(html.includes(KEY), false);
  });

  it("lays out the official settings page and keeps the key off it", () => {
    const official = renderPage(view());
    assert.match(official, /class="modules"/);
    assert.match(official, /class="display"/);
    assert.match(official, /\.tile \{ border: 1px solid light-dark\(#e6e6e6, #3d3d3d\); \}/);
    assert.match(official, /\.display \{ display: none; \}/);
    assert.match(official, /class="page-head"><h2>教室設定<\/h2><p>連線、模型與開發環境。<\/p>/);
    assert.match(official, /class="badge off">無課堂模型</);
    assert.doesNotMatch(official, /目前模型|使用自己的帳號/);
    assert.match(official, />課堂</);
    assert.match(official, />個人</);
    assert.match(official, /<h2>環境<\/h2><span class="badge off">未完成<\/span>/);
    assert.match(official, /<em class="missing">未安裝<\/em>/);
    assert.match(official, /<h2>課程安裝<\/h2>/);
    assert.match(official, /<h2>課程片段<\/h2>/);
    assert.match(official, /<details class="course-section" data-course-section="install" open><summary/);
    assert.match(official, /<details class="course-section" data-course-section="snippets" open><summary/);
    assert.match(official, /這堂課沒有片段。/);
    assert.equal(official.includes("<h2>指令</h2>"), false);
    assert.equal(official.includes("<h2>課程</h2>"), false);
    const withSnippet = renderPage(
      view({
        catalog: {
          source: "local",
          actions: [
            {
              id: "tools",
              title: "安裝 tools",
              kind: "package",
              command: "echo hi",
            },
          ],
          snippets: [
            { id: "stub", title: "骨架", body: "print(1)\n", pasteHint: "main.py" },
          ],
        },
        pendingCommand: "echo hi",
      }));
    assert.match(withSnippet, /class="kind-tag">套件</);
    assert.match(withSnippet, /<article class="install-card"><span class="install-number" aria-hidden="true">1<\/span><div class="install-main"><div class="install-line"><strong><span class="visually-hidden">安裝 1：<\/span>安裝 tools<\/strong><span data-kind="package" class="kind-tag">套件<\/span><\/div><\/div><form method="post" action="\/prepare">/);
    assert.match(withSnippet, /<button type="submit"[^>]*>安裝<\/button>/);
    assert.equal(withSnippet.includes("install-top"), false);
    assert.equal(withSnippet.includes("查看完整指令"), false);
    assert.equal(withSnippet.includes("<code>echo hi</code>"), false);
    assert.match(withSnippet, /class="confirm-dialog"/);
    assert.match(withSnippet, /確認安裝/);
    assert.match(withSnippet, /確認執行/);
    assert.equal(withSnippet.includes("<h3>指令輸出</h3>"), false);
    const outputted = renderPage(
      view({ commandOutput: "Installed 1 package\n" }));
    assert.equal(outputted.includes('class="command-output"'), false);
    assert.equal(outputted.includes("Installed 1 package"), false);
    assert.equal(outputted.includes('class="confirm-dialog"'), false);
    assert.match(withSnippet, /骨架/);
    assert.match(withSnippet, /<article class="snippet-card"><span class="snippet-number" aria-hidden="true">1<\/span>/);
    assert.match(withSnippet, /<div class="snippet-line"><strong><span class="visually-hidden">片段 1：<\/span>骨架<\/strong><span class="snippet-hint">main\.py<\/span><\/div>/);
    assert.equal(withSnippet.includes('<p class="hint">main.py</p>'), false);
    assert.match(withSnippet, /<button type="button" data-copy-snippet="stub" aria-label="複製「骨架」"><svg[^]*?<\/svg><span>複製<\/span><\/button>/);
    assert.match(withSnippet, /<details class="snippet-peek"><summary>查看內容<\/summary><pre class="snippet-code">print\(1\)\n<\/pre><\/details>/);
    assert.equal(withSnippet.includes('data-kind="snippet"'), false);
    const copiedSnippet = renderPage(view({
      catalog: {
        source: "local",
        actions: [],
        snippets: [
          { id: "a", title: "第一段", body: "one" },
          { id: "b", title: "第二段", body: "two" },
        ],
      },
      copiedSnippetIds: ["b"],
    }));
    assert.match(copiedSnippet, /<article class="snippet-card"><span class="snippet-number" aria-hidden="true">1<\/span>[^]*?<span>複製<\/span>/);
    assert.match(copiedSnippet, /<article class="snippet-card copied"><span class="snippet-number" aria-hidden="true">2<\/span>/);
    assert.match(copiedSnippet, /<button type="button" class="quiet" data-copy-snippet="b" aria-label="再複製一次「第二段」"><svg[^]*?<\/svg><span>✓ 已複製<\/span><\/button>/);
    assert.equal(withSnippet.includes(">展開</button>"), false);
    assert.equal(withSnippet.includes("<h3>本課片段</h3>"), false);
    assert.equal(withSnippet.includes("這堂課沒有片段。"), false);
    const installAt = withSnippet.indexOf("<h2>課程安裝</h2>");
    const snippetAt = withSnippet.indexOf("<h2>課程片段</h2>");
    const actionAt = withSnippet.indexOf("安裝 tools");
    const titleAt = withSnippet.indexOf("骨架");
    assert.equal(installAt < snippetAt, true);
    assert.equal(actionAt < snippetAt && titleAt > snippetAt, true);
    assert.match(official, /aria-label="更新課堂內容"/);
    const readyTools = [
      { id: "uv" as const, label: "uv", readiness: "ready" as const, selected: false },
      { id: "git" as const, label: "git", readiness: "ready" as const, selected: false },
      { id: "node" as const, label: "Node.js", readiness: "ready" as const, selected: false },
      { id: "pwsh" as const, label: "PowerShell 7", readiness: "ready" as const, selected: false },
    ];
    const ready = renderPage(view({ tools: readyTools }));
    assert.match(ready, /<h2>環境<\/h2><span class="badge">已就緒<\/span>/);
    const nonePicked = renderPage(view({ installAvailable: true }));
    assert.match(nonePicked, /class="go" disabled>確認安裝/);
    const onePicked = renderPage(
      view({
        installAvailable: true,
        tools: [
          { id: "uv", label: "uv", readiness: "missing", selected: true },
          { id: "git", label: "git", readiness: "missing", selected: false },
          { id: "node", label: "Node.js", readiness: "ready", selected: false },
          { id: "pwsh", label: "PowerShell 7", readiness: "missing", selected: false },
        ],
      }));
    assert.match(onePicked, /class="go">確認安裝/);
    const classroom = renderPage(
      view({ mode: "classroom", modelId: "gpt", modelRestart: ["codex"] }));
    assert.match(classroom, /class="badge">課堂可用 1 個</);
    assert.match(classroom, /<li>gpt<\/li>/);
    assert.doesNotMatch(classroom, /class="model-value"/);
    assert.match(classroom, /Codex 還在裝睡。重新開啟 Codex 後生效/);
    assert.match(official, /\.restart \{ color: light-dark\(#9a4a08, #fbbf24\); \}/);
    assert.match(official, /:root:not\(\[data-appearance="light"\]\) \{ --bg: #212121; \}/);
    assert.doesNotMatch(official, /data-setting="資料夾"/);
    assert.match(official, /action="\/pick-folder"/);
    assert.match(official, />選擇專案資料夾</);
    assert.equal(official.includes("設定專案資料夾"), false);
    const picked = renderPage(view({ projectFolder: "D:\\lesson" }));
    assert.match(picked, />變更</);
    assert.match(official, /尚未選擇安裝位置/);
    assert.equal((official.match(/<form[^>]*action="\/pick-folder"/g) ?? []).length, 1);
    assert.ok(official.indexOf('class="project-folder-row"') < official.indexOf('data-setting="環境"'));
    assert.ok(official.indexOf('data-setting="環境"') < official.indexOf('data-course-section="install"'));
    assert.equal(official.includes("安裝課程時會寫進這裡。"), false);
    assert.match(picked, /class="folder-path" title="D:\\lesson">D:\\lesson</);
    const bad = renderPage(view({ folderError: "這不是資料夾。" }));
    assert.match(bad, /這不是資料夾。/);
    assert.match(official, /class="brand-title">VansPod</);
    assert.match(official, /grid-template-columns: 232px/);
    assert.match(official, /translateX\(-100%\)/);
    assert.match(official, /class="tile-head"><h2>連線<\/h2><span class="badge">已連線<\/span>/);
    const offline = renderPage(view({ connected: false }));
    assert.match(offline, /class="badge off">未連線</);
    assert.match(official, /class="connection-copy"/);
    assert.equal(official.includes(">複製 Classroom API Key<"), false);
    const welcomed = renderPage(
      view({
        displayName: "Jeff",
        courseTitle: "Jeff AI 素養課程",
        sessionTitle: "第一堂 : 先問，為什麼?",
        classLabel: "Jeff AI 素養課程 · 第一堂 : 先問，為什麼?",
        detail: "Classroom API Key 已設定。",
      }));
    assert.match(welcomed, /class="connection-meta"><span>第一堂 : 先問，為什麼\?<\/span><span class="connection-separator" aria-hidden="true">·<\/span><span>Jeff<\/span>/);
    assert.match(welcomed, /class="course-title">Jeff AI 素養課程</);
    assert.match(welcomed, /API Key 已設定/);
    assert.match(welcomed, /class="key-row"/);
    assert.match(welcomed, /清除連線/);
    assert.equal(welcomed.includes('<p class="class-label">'), false);
    assert.equal(welcomed.includes('<p class="detail">Classroom API Key 已設定。</p>'), false);
    assert.equal(welcomed.includes("邀請碼"), false);
    assert.equal(official.includes('class="shell"'), false);
    assert.equal(official.includes(KEY), false);
  });
});

describe("Environment Install card", () => {
  const tools = [
    { id: "uv" as const, label: "uv", readiness: "ready" as const, version: "uv 0.5.1", selected: false },
    { id: "git" as const, label: "git", readiness: "missing" as const, reason: "找不到 git", selected: true },
    { id: "node" as const, label: "Node.js", readiness: "needsRepair" as const, version: "v25.0.0", reason: "需要 Node.js LTS，且 npm 必須可正常執行", selected: true },
    { id: "pwsh" as const, label: "PowerShell 7", readiness: "ready" as const, version: "PowerShell 7.4.6", selected: false },
  ];
  const row = (html: string, id: string) => html.match(new RegExp(`<label class="tool"><input type="checkbox" name="tool" value="${id}"[\\s\\S]*?</label>`))?.[0] ?? "";

  it("shows each tool's Environment Tool Readiness and offers 安裝 or 修復", () => {
    const html = renderPage(view({ installAvailable: true, tools }));
    assert.match(row(html, "uv"), /<em>已就緒<\/em>/);
    assert.doesNotMatch(row(html, "uv"), /tool-action/);
    assert.match(row(html, "git"), /<em class="missing">未安裝<\/em><span class="tool-action">安裝<\/span>/);
    assert.match(row(html, "node"), /<em class="needs-repair">需要修復<\/em><span class="tool-action">修復<\/span>/);
    assert.match(row(html, "node"), /title="需要 Node\.js LTS，且 npm 必須可正常執行"/);
    assert.match(html, /<h2>環境<\/h2><span class="badge off">未完成<\/span>/);
    assert.match(html, /尚缺 2 項工具/);
  });

  it("lets the student install without a Project Folder", () => {
    const html = renderPage(view({ installAvailable: false, tools }));
    assert.equal(/<button[^>]*form="settings-environment"[^>]*>確認安裝/.test(html), true);
    assert.doesNotMatch(html.match(/<button[^>]*form="settings-environment"[^>]*>確認安裝/)?.[0] ?? "", /disabled/);
  });

  it("shows tools as being checked, not as 未安裝, until the first check finishes", () => {
    const html = renderPage(view({ tools: tools.map((tool) => ({ id: tool.id, label: tool.label, readiness: "checking" as const, selected: false })) }));
    for (const tool of tools) assert.match(row(html, tool.id), /<em class="checking">檢查中<\/em>/);
    assert.doesNotMatch(html, /未安裝/);
    assert.doesNotMatch(html, /尚缺/);
    assert.match(html, /正在檢查工具/);
    assert.match(html, /<h2>環境<\/h2><span class="badge off">檢查中<\/span>/);
  });

  it("counts a tool that needs repair as not ready", () => {
    const html = renderPage(view({ tools: tools.map((tool) => ({ ...tool, readiness: tool.id === "node" ? "needsRepair" as const : "ready" as const })) }));
    assert.match(html, /<span class="badge off">未完成<\/span>/);
    assert.match(html, /尚缺 1 項工具/);
  });

  it("offers 開啟紀錄資料夾 in the environment card after an install, but not while one runs", () => {
    const card = (html: string) => html.match(/<section[^>]*data-setting="環境"[\s\S]*?<\/section>/)?.[0] ?? "";
    const openLog = /<form method="post" action="\/environment-log"><button type="submit" class="quiet">開啟紀錄資料夾<\/button><\/form>/;
    assert.doesNotMatch(renderPage(view({ tools })), /environment-log/);
    const folder = "C:\\VansPod\\InstallLogs\\2026-10-20_100000";
    assert.match(card(renderPage(view({ tools, environmentLogFolder: folder }))), openLog);
    assert.doesNotMatch(renderPage(view({ tools, environmentLogFolder: folder, commandRunning: true })), /environment-log/);
    assert.doesNotMatch(renderPage(view({ tools, environmentLogFolder: folder })), /InstallLogs/, "the path stays off the page");
  });

  it("does not offer 開啟 VS Code in the environment card, even while VS Code is ready", () => {
    const withVsCode = (readiness: "ready" | "needsRepair" | "missing" | "checking") =>
      [...tools, { id: "vscode" as const, label: "VS Code", readiness, selected: false }];
    for (const readiness of ["ready", "needsRepair", "missing", "checking"] as const) {
      const html = renderPage(view({ tools: withVsCode(readiness) }));
      assert.doesNotMatch(html, /open-vscode/, readiness);
      assert.doesNotMatch(html, /開啟 VS Code/, readiness);
    }
  });

  it("shows each tool's stage and download progress while an Environment Install runs", () => {
    const MB = 1024 * 1024;
    const running = [
      { ...tools[0], progress: { stage: "done" as const } },
      { ...tools[1], progress: { stage: "downloading" as const, downloaded: 2 * MB, total: 8 * MB } },
      { ...tools[2], progress: { stage: "waiting" as const } },
      tools[3],
    ];
    const html = renderPage(view({ commandRunning: true, environmentInstalling: true, tools: running }));
    const stage = (id: string) => row(html, id).match(new RegExp(`<span class="tool-stage" data-environment-stage="${id}">([^<]*)</span>`))?.[1];
    assert.equal(stage("uv"), "完成");
    assert.equal(stage("git"), "下載中 2.0 / 8.0 MB（25%）");
    assert.equal(stage("node"), "等待中");
    assert.equal(stage("pwsh"), undefined, "tools outside this install keep their readiness");
    assert.match(row(html, "pwsh"), /<em>已就緒<\/em>/);
    assert.match(html, /<details class="environment-tools" open>/);
    assert.match(html, /正在安裝工具…/);
    assert.match(html, /<form[^>]*data-environment-progress/);
  });

  it("words every Environment Install stage for the student", () => {
    const MB = 1024 * 1024;
    assert.equal(environmentStageText({ stage: "waiting" }), "等待中");
    assert.equal(environmentStageText({ stage: "preparing" }), "準備中");
    assert.equal(environmentStageText({ stage: "downloading" }), "下載中");
    assert.equal(environmentStageText({ stage: "downloading", downloaded: 3.5 * MB }), "下載中 3.5 MB");
    assert.equal(environmentStageText({ stage: "downloading", downloaded: 0, total: 0 }), "下載中 0.0 MB");
    assert.equal(environmentStageText({ stage: "downloading", downloaded: 50 * MB, total: 100 * MB }), "下載中 50.0 / 100.0 MB（50%）");
    assert.equal(environmentStageText({ stage: "installing" }), "安裝中");
    assert.equal(environmentStageText({ stage: "verifying" }), "驗證中");
    assert.equal(environmentStageText({ stage: "done" }), "完成");
    assert.equal(environmentStageText({ stage: "failed" }), "失敗");
  });

  it("renders the winget row without a checkbox and reports its stage for polling", () => {
    const running = tools.map((tool) => ({ ...tool, progress: { stage: "waiting" as const } }));
    const base = { commandRunning: true, environmentInstalling: true, tools: running };
    const stage = (winget: ClassroomAppView["winget"]) => environmentStatus(view({ ...base, winget })).tools[0];
    assert.deepEqual(stage({ stage: "downloading", downloaded: 1, total: 4, partIndex: 2, partCount: 2 }), { id: "winget", stage: "下載中（2/2） 25%" });
    assert.deepEqual(stage({ stage: "installing" }), { id: "winget", stage: "安裝中" });
    assert.deepEqual(stage({ stage: "done" }), { id: "winget", stage: "完成" });
    assert.deepEqual(stage({ stage: "failed", reason: "下載失敗" }), { id: "winget", stage: "失敗：下載失敗，改從官方網站下載" });
    const html = mainOf(renderPage(view({ ...base, winget: { stage: "installing" } })));
    assert.match(html, /data-environment-stage="winget">安裝中</);
    assert.doesNotMatch(html, /value="winget"/);
    assert.doesNotMatch(mainOf(renderPage(view({ ...base }))), /data-environment-stage="winget"/);
  });

  it("reports the running Environment Install's stages for polling", () => {
    const running = [
      { ...tools[0], progress: { stage: "installing" as const } },
      { ...tools[1], progress: { stage: "downloading" as const, downloaded: 1024 * 1024 } },
      tools[2],
      tools[3],
    ];
    assert.deepEqual(environmentStatus(view({ commandRunning: true, environmentInstalling: true, tools: running })), {
      running: true,
      tools: [{ id: "uv", stage: "安裝中" }, { id: "git", stage: "下載中 1.0 MB" }],
    });
    assert.deepEqual(environmentStatus(view({ tools })), { running: false, tools: [] });
  });

  it("polls for progress while an Environment Install runs", () => {
    const html = renderPage(view({ commandRunning: true, environmentInstalling: true, tools: [{ ...tools[1], progress: { stage: "waiting" as const } }] }));
    assert.ok(html.includes(environmentProgressScript));
  });

  it("polls while the first Environment Tool Readiness check runs, so the card shows the results without a manual refresh", () => {
    const checking = tools.map((tool) => ({ ...tool, readiness: "checking" as const }));
    assert.match(renderPage(view({ tools: checking })), /<form[^>]*data-environment-progress/);
    assert.equal(environmentStatus(view({ tools: checking })).running, true);
  });

  it("does not poll for progress when no Environment Install runs", () => {
    assert.doesNotMatch(renderPage(view({ tools })), /<form[^>]*data-environment-progress/);
    assert.doesNotMatch(renderPage(view({ tools, commandRunning: true })), /<form[^>]*data-environment-progress/, "a Course Install Action is not an Environment Install");
  });
});
describe("Abort Install on the page", () => {
  const abortForms = (html: string) => [...html.matchAll(/<form[^>]*action="\/abort-install"[^>]*>[\s\S]*?<\/form>/g)].map((match) => match[0]);

  it("puts 停止安裝 where 取消 was in the running Course Install Action dialog", () => {
    const html = renderPage(view({ commandRunning: true, pendingCommand: "uv run streamlit run app.py", projectFolder: "D:\\lesson" }));
    const choices = html.match(/<div class="confirm-dialog"[\s\S]*?<div class="choices">([\s\S]*?)<\/div>/)?.[1] ?? "";
    const forms = [...choices.matchAll(/<form[^>]*>[\s\S]*?<\/form>/g)].map((match) => match[0]);
    assert.deepEqual(forms.map((form) => form.match(/action="([^"]+)"/)?.[1]), ["/confirm", "/cancel", "/abort-install"]);
    assert.match(forms[0], /<form[^>]*data-reserved/);
    assert.match(forms[1], /<form[^>]*hidden/);
    assert.match(forms[2], /停止安裝/);
    assert.doesNotMatch(forms[2].match(/<form[^>]*>/)?.[0] ?? "", /hidden/);
  });

  it("replaces 確認安裝 with 停止安裝 in the environment card while an Environment Install runs", () => {
    const html = renderPage(view({ commandRunning: true }));
    const card = html.match(/<section[^>]*data-setting="環境"[\s\S]*?<\/section>/)?.[0] ?? "";
    const actions = card.match(/<div class="settings-actions">([\s\S]*)<\/div>/)?.[1] ?? "";
    assert.match(actions, /<button[^>]*form="settings-environment"[^>]*hidden[^>]*>確認安裝/);
    const form = abortForms(actions)[0] ?? "";
    assert.ok(actions.trimEnd().endsWith(form), "停止安裝 takes the last slot");
    assert.match(form, /停止安裝/);
    assert.doesNotMatch(form.match(/<form[^>]*>/)?.[0] ?? "", /hidden/);
  });

  it("keeps every 停止安裝 hidden when nothing is installing, and asks before aborting", () => {
    const html = renderPage(view({ pendingCommand: "echo hi", projectFolder: "D:\\lesson" }));
    const forms = abortForms(html);
    assert.ok(forms.length >= 2);
    for (const form of forms) assert.match(form.match(/<form[^>]*>/)?.[0] ?? "", /hidden/);
    assert.match(html, /停止後安裝可能不完整，確定停止？/);
  });
});

describe("Prompt 觀察室 page", () => {
  const sideNav = (html: string) => html.match(/<nav aria-label="選單">[\s\S]*?<\/nav>/)?.[0] ?? "";
  const items = (nav: string) => [...nav.matchAll(/<a [^>]*class="side-item"[^>]*>[\s\S]*?<\/a>/g)].map(match => match[0]);

  it("lists 教室設定, Prompt 觀察室 and 遠端 Agent in the side menu, marking the current page", () => {
    const settings = items(sideNav(renderPage(view())));
    assert.equal(settings.length, 3);
    assert.match(settings[0], /教室設定/); assert.match(settings[1], /Prompt 觀察室/); assert.match(settings[2], /遠端 Agent/);
    assert.match(settings[0], /aria-current="page"/); assert.doesNotMatch(settings[1], /aria-current/); assert.doesNotMatch(settings[2], /aria-current/);
    assert.match(settings[1], /href="\/prompt-inspector"/);
    assert.match(settings[2], /href="\/remote-agent"/);

    const inspector = renderInspectorPage({ recording: false, captures: [], dropped: 0 });
    const inspectorItems = items(sideNav(inspector));
    assert.equal(inspectorItems.length, 3);
    assert.doesNotMatch(inspectorItems[0], /aria-current/); assert.match(inspectorItems[1], /aria-current="page"/); assert.doesNotMatch(inspectorItems[2], /aria-current/);
    assert.match(inspectorItems[0], /href="\/"/);

    const remote = items(sideNav(renderRemoteAgentPage(view())));
    assert.equal(remote.length, 3);
    assert.doesNotMatch(remote[0], /aria-current/); assert.doesNotMatch(remote[1], /aria-current/); assert.match(remote[2], /aria-current="page"/);
  });

  it("keeps 法鬥超人 patrolling in the page head, outside the redrawn list", () => {
    for (const recording of [false, true]) {
      const html = renderInspectorPage({ recording, captures: [], dropped: 0 });
      const head = html.match(/<header class="page-head pi-head">[\s\S]*?<\/header>/)?.[0] ?? "";
      assert.match(head, /class="connection-mascot"/);
      assert.doesNotMatch(head, /mascot-waiting/);
      assert.match(html, /\.mascot-traveler \{/);
      assert.match(html, /\.mascot-pause/);
    }
  });

  it("stretches 法鬥超人's walks for a wider lane and shortens them for a narrower one, keeping the 6-second rests", () => {
    const wide = patrolKeyframes("-fit", 2);
    assert.equal(wide.lap, 60);
    assert.deepEqual(wide.marks, [0, 12, 18, 42, 48, 60]);
    // Arrives left at 12s, rests until 18s, arrives right at 42s, rests until 48s.
    assert.match(wide.css, /@keyframes mascot-walk-fit \{[\s\S]*?20%, 30% \{ transform: translateX\(0\)/);
    assert.match(wide.css, /70%, 80% \{ transform: translateX\(max/);
    assert.deepEqual(patrolKeyframes("-fit", 0.5).marks, [0, 3, 9, 15, 21, 24]);
  });

  it("keeps 教室設定 on the 36-second lap with its original keyframe stops", () => {
    const base = patrolKeyframes("", 1);
    assert.equal(base.lap, 36);
    assert.match(base.css, /16\.666667%, 33\.333333% \{ transform: translateX\(0\)/);
    assert.match(base.css, /66\.666667%, 83\.333333% \{ transform: translateX\(max/);
    assert.doesNotMatch(renderPage(view()), /mascot-walk-fit/);
  });

  it("alternates 法鬥超人's footsteps at any lane width", () => {
    for (const scale of [1, 1.37, 2.71, 0.6]) {
      const left = patrolKeyframes("-fit", scale).css.match(/@keyframes mascot-left-step-fit \{[\s\S]*?\}\s*\}/)?.[0] ?? "";
      const angles = [...left.matchAll(/rotate\((-?\d+)deg\)/g)].map(match => Number(match[1]));
      assert.ok(angles.includes(5) && angles.includes(-5), `scale ${scale} steps both ways`);
      angles.forEach((angle, index) => {
        if (angle !== 0 && index > 0) assert.notEqual(angle, angles[index - 1], `scale ${scale} frame ${index}`);
      });
    }
  });

  it("fits 法鬥超人's lap to the Prompt 觀察室 lane", () => {
    const inspector = renderInspectorPage({ recording: false, captures: [], dropped: 0 });
    assert.match(inspector, /\.pi-head \.mascot-traveler \{ animation-name: mascot-walk-fit; animation-duration: var\(--patrol-lap, 36s\); \}/);
    assert.match(inspector, /<style id="mascot-patrol-fit">@keyframes mascot-walk-fit/);
  });

  it("turns 法鬥超人 around instantly at each end of the patrol, on both pages", () => {
    for (const html of [renderPage(view()), renderInspectorPage({ recording: false, captures: [], dropped: 0 }), renderRemoteAgentPage(view())]) {
      assert.match(html, /\.mascot-facing \{[^}]*animation: mascot-turn 36s step-end/);
      assert.match(html, /\.mascot-logo \{[^}]*animation: mascot-turn 36s step-end/);
    }
  });

  it("shares the mobile drawer and appearance toggle with 教室設定", () => {
    for (const html of [renderInspectorPage({ recording: false, captures: [], dropped: 0 }), renderRemoteAgentPage(view())]) {
      assert.match(html, /class="menu-toggle"[^>]*aria-controls="side-menu"/);
      assert.match(html, /<header class="bar" id="side-menu">/);
      assert.match(html, /class="drawer-scrim"/);
      assert.match(html, /data-appearance-toggle/);
    }
  });

  it("puts the 版本更新 button next to the appearance toggle at the foot of the side menu, on both pages", () => {
    for (const html of [renderPage(view()), renderInspectorPage({ recording: false, captures: [], dropped: 0 }), renderRemoteAgentPage(view())]) {
      const menu = html.match(/<header class="bar" id="side-menu">[\s\S]*?<\/header>/)?.[0] ?? "";
      const foot = menu.match(/<div class="side-foot">[\s\S]*?<\/div>/)?.[0] ?? "";
      assert.match(foot, /data-appearance-toggle/);
      assert.match(foot, /<button type="button" class="update-button" data-version-update hidden aria-label="檢查更新"[^>]*><svg/);
    }
  });

  it("drops the 離開 card and puts an icon-only 結束 VansPod button last in the side-menu foot, on both pages", () => {
    for (const html of [renderPage(view()), renderInspectorPage({ recording: false, captures: [], dropped: 0 }), renderRemoteAgentPage(view())]) {
      assert.doesNotMatch(html, /<h2>離開<\/h2>/);
      const menu = html.match(/<header class="bar" id="side-menu">[\s\S]*?<\/header>/)?.[0] ?? "";
      const foot = menu.slice(menu.indexOf('<div class="side-foot">'));
      const power = foot.match(/<button[^>]*data-power-toggle[^>]*>([\s\S]*?)<\/button>/);
      assert.ok(power, "power button in the foot");
      assert.ok(foot.indexOf("data-version-update") < foot.indexOf("data-power-toggle"));
      assert.match(power[0], /aria-label="結束或移除 VansPod"/);
      assert.match(power[0], /aria-expanded="false"/);
      assert.doesNotMatch(power[1].replace(/<svg[\s\S]*?<\/svg>/g, ""), /[^\s<>]+(?![^<]*>)/, "icon only");
    }
  });

  it("opens 結束 VansPod into a hidden panel that explains the effect and offers 取消 before 結束", () => {
    const html = renderPage(view());
    const panel = html.match(/<div class="power-panel"[^>]*>[\s\S]*?<!-- \/power-panel -->/)?.[0] ?? "";
    assert.match(panel, /^<div class="power-panel"[^>]*\bhidden\b/);
    assert.match(panel, /課堂資料保留/);
    assert.match(panel, /<p class="power-message" role="status" data-lifecycle-message><\/p>/);
    const cancel = panel.indexOf("data-power-close");
    const stop = panel.indexOf('action="/stop"');
    assert.ok(cancel !== -1 && stop !== -1 && cancel < stop, "取消 comes before 結束");
  });

  it("offers 開始錄製 and 清除 while recording is off", () => {
    const html = renderInspectorPage({ recording: false, captures: [], dropped: 0 });
    const bar = html.match(/<section[^>]*class="tile pi-recorder"[\s\S]*?<\/section>/)?.[0] ?? "";
    assert.match(bar, /<form method="post" action="\/prompt-capture\/start"><button[^>]*>開始錄製<\/button><\/form>/);
    assert.match(bar, /action="\/prompt-capture\/clear"><button[^>]*>清除<\/button>/);
    assert.doesNotMatch(bar, /暫停/);
    assert.doesNotMatch(bar, /pi-rec-dot/);
  });

  it("offers 暫停 and 清除 while recording", () => {
    const html = renderInspectorPage({ recording: true, captures: [], dropped: 0 });
    const bar = html.match(/<section[^>]*class="tile pi-recorder"[\s\S]*?<\/section>/)?.[0] ?? "";
    assert.match(bar, /錄製中/);
    assert.match(bar, /pi-rec-dot/);
    assert.match(bar, /action="\/prompt-capture\/pause"><button[^>]*>暫停<\/button>/);
    assert.match(bar, /action="\/prompt-capture\/clear"><button[^>]*>清除<\/button>/);
    assert.doesNotMatch(bar, /開始錄製/);
  });

  it("explains memory-only storage, the 20 limit and Classroom-only capture, with an empty-state hint", () => {
    const html = renderInspectorPage({ recording: false, captures: [], dropped: 0 });
    assert.match(html, /只記在這台電腦的記憶體，最多 20 筆，關掉 VansPod 就清除。只有切到「課堂」的客戶端會被記錄。/);
    assert.match(html, /切到「課堂」並開始錄製後，送出的 prompt 會出現在這裡/);
  });

  function recorded() {
    const capture = createPromptCapture(); capture.start();
    const sent = (messages: unknown[]) => ({
      model: "claude-sonnet", system: [{ type: "text", text: "You are Claude Code." }],
      tools: [{ name: "Read", description: "Reads a file. Paths are absolute.", input_schema: { type: "object" } }, { name: "Skill", description: "Invoke a skill.", input_schema: { type: "object" } }],
      messages,
    });
    capture.record({ client: "claude", adapter: "messages", path: "/v1/messages", raw: { client_marker: "older" }, sent: sent([{ role: "user", content: "older ask" }]) });
    capture.record({ client: "claude", adapter: "messages", path: "/v1/messages", raw: { client_marker: "raw-only" }, sent: sent([
      { role: "user", content: [{ type: "text", text: "<system-reminder>skills: tdd</system-reminder>" }, { type: "text", text: "讀 <hello>.py" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "hello.py" } }] },
    ]) });
    return { recording: true, ...capture.list() };
  }

  it("lists captures newest first with number, client, model, time, summary and a size bar", () => {
    const html = renderInspectorPage(recorded());
    assert.doesNotMatch(html.match(/<main[\s\S]*<\/main>/)?.[0] ?? "", /送出的 prompt 會出現在這裡/);
    const list = html.match(/<div class="pi-req-list">[\s\S]*?<\/div><\/section>/)?.[0] ?? "";
    const items = [...list.matchAll(/<button[^>]*class="pi-req[^"]*"[\s\S]*?<\/button>/g)].map(match => match[0]);
    assert.equal(items.length, 2);
    assert.match(html, /<section class="tile pi-list"><div class="tile-head"><h2>觀察紀錄<\/h2>/);
    assert.match(items[0], /#2 Claude Code/); assert.match(items[1], /#1 Claude Code/);
    assert.match(items[0], /<span class="pi-req-model">claude-sonnet<\/span>/);
    assert.match(items[0], /\d\d:\d\d:\d\d/);
    assert.match(items[0], /呼叫 Read/); assert.match(items[1], /older ask/);
    assert.match(items[0], /class="pi-stack"/);
    assert.match(items[0], /class="pi-req on"/);
  });

  it("shows the newest capture's anatomy: meta row, size bar, legend and three sections", () => {
    const html = renderInspectorPage(recorded());
    const detail = html.match(/<section class="tile pi-detail">[\s\S]*<\/section><\/div>/)?.[0] ?? "";
    assert.match(detail, /#2 解剖/);
    assert.match(detail, /Claude Code · claude-sonnet · Messages · messages adapter · 約 \d+ tokens（估算）/);
    assert.match(detail, /class="pi-stack"/);
    assert.match(detail, /class="pi-legend"/);
    assert.match(detail, /data-view="parts"[^>]*>結構</); assert.match(detail, /data-view="raw"[^>]*>原始 JSON</);
    assert.match(detail, /<details class="pi-sec" data-sec="system"[^>]*>[\s\S]*You are Claude Code\./);
    const tools = detail.match(/<details class="pi-sec" data-sec="tools"[\s\S]*?<\/details><\/details>/)?.[0] ?? "";
    assert.match(tools, /<code>Read<\/code><span>Reads a file\.<\/span>/);
    assert.match(tools, /class="pi-tool is-skill"/);
    const talk = detail.match(/<details class="pi-sec" data-sec="messages"[\s\S]*/)?.[0] ?? "";
    assert.match(talk, /class="pi-msg role-user is-reminder[^"]*"[\s\S]*?User（客戶端自動附加）[\s\S]*?<mark class="pi-skill">/);
    assert.match(talk, /讀 &lt;hello&gt;\.py/);
    assert.match(talk, /Assistant 呼叫工具 <code>Read<\/code>[\s\S]*?file_path/);
  });

  it("names the client, protocol and adapter in the meta row for Responses and Chat Completions captures", () => {
    for (const [client, adapter, path, sent, label] of [
      ["codex", "responses", "/v1/responses", { model: "gpt-5", input: "hi" }, "Codex · gpt-5 · Responses · responses adapter"],
      ["copilot", "chat", "/v1/chat/completions", { model: "gpt-4o", messages: [{ role: "user", content: "hi" }] }, "VS Code Chat · gpt-4o · Chat Completions · chat adapter"],
    ] as const) {
      const capture = createPromptCapture(); capture.start();
      capture.record({ client, adapter, path, sent, raw: {} });
      const html = renderInspectorPage({ recording: true, ...capture.list() });
      assert.match(html, new RegExp(`<p class="pi-meta">${label} · 約 \\d+ tokens（估算）</p>`));
      assert.match(html, new RegExp(`POST ${path}\\n\\{`));
    }
  });

  it("offers the raw JSON sent to Router, with its path, and the client's original request", () => {
    const html = renderInspectorPage(recorded());
    assert.match(html, /data-raw="sent"[^>]*>送給 Router</);
    assert.match(html, /data-raw="raw"[^>]*>客戶端原始請求</);
    assert.match(html, /POST \/v1\/messages\n\{/);
    assert.match(html, /raw-only/);
  });

  it("marks failed requests and Web Search follow-ups, and says how many older captures were dropped", () => {
    const capture = createPromptCapture(); capture.start();
    const ask = (text: string, webSearchFollowUp = false) => capture.record({ client: "claude", adapter: "messages", path: "/v1/messages", raw: {}, sent: { model: "m", messages: [{ role: "user", content: text }] }, webSearchFollowUp });
    for (let index = 0; index < 21; index++) ask(`ask ${index}`);
    ask("search again", true)(503);
    const html = renderInspectorPage({ recording: true, ...capture.list() });
    const list = html.match(/<section class="tile pi-list">[\s\S]*?<\/section>/)?.[0] ?? "";
    const items = [...list.matchAll(/<button[^>]*class="pi-req[^"]*"[\s\S]*?<\/button>/g)].map(match => match[0]);
    assert.match(items[0], /class="[^"]*pi-failed[^"]*"[^>]*>失敗 HTTP 503</);
    assert.match(items[0], />Web Search 追加</);
    assert.doesNotMatch(items[1], /失敗 HTTP|Web Search 追加/);
    assert.match(list, /較早的 2 筆已捨去/);
    const detail = html.match(/<section class="tile pi-detail">[\s\S]*<\/section><\/div>/)?.[0] ?? "";
    assert.match(detail, /失敗 HTTP 503/);
    assert.match(detail, /Web Search 追加/);
  });

  it("fades what was sent before, tags this turn's additions and marks new conversations", () => {
    const capture = createPromptCapture(); capture.start();
    const first = [{ role: "user", content: "older ask" }];
    capture.record({ client: "claude", adapter: "messages", path: "/v1/messages", raw: {}, sent: { model: "m", messages: first } });
    capture.record({ client: "claude", adapter: "messages", path: "/v1/messages", raw: {}, sent: { model: "m", messages: [...first, { role: "assistant", content: "done" }, { role: "user", content: "next ask" }] } });
    const html = renderInspectorPage({ recording: true, ...capture.list() });
    const list = html.match(/<div class="pi-req-list">[\s\S]*?<\/div><\/section>/)?.[0] ?? "";
    const items = [...list.matchAll(/<button[^>]*class="pi-req[^"]*"[\s\S]*?<\/button>/g)].map(match => match[0]);
    assert.doesNotMatch(items[0], /新對話/); assert.match(items[1], /新對話/);
    assert.match(items[0], /next ask/);
    const detail = html.match(/<section class="tile pi-detail">[\s\S]*<\/section><\/div>/)?.[0] ?? "";
    assert.doesNotMatch(detail.match(/<div class="tile-head">[\s\S]*?<\/div>/)?.[0] ?? "", /新對話/);
    const talk = detail.match(/<details class="pi-sec" data-sec="messages"[\s\S]*/)?.[0] ?? "";
    assert.match(talk, /<div class="pi-msg role-user"><div class="pi-msg-head"><span>User<\/span><\/div><pre>older ask/);
    assert.match(talk, /class="pi-msg role-user is-new"><div class="pi-msg-head"><span>User<\/span><span class="pi-new">本輪新增<\/span><\/div><pre>next ask/);
    assert.match(html, /\.pi-msg:not\(\.is-new\) \{ opacity:/);
    const firstDetail = inspectorBody(capture.list(), { selected: 1, view: "parts", raw: "sent" }).match(/<section class="tile pi-detail">[\s\S]*/)?.[0] ?? "";
    assert.match(firstDetail, /<div class="tile-head"><h2>#1 解剖<\/h2><span class="badge">新對話<\/span><\/div>/);
  });

  it("refreshes every two seconds and stacks list and detail on narrow screens", () => {
    const html = renderInspectorPage(recorded());
    assert.match(html, /fetch\("\/prompt-capture"/);
    assert.match(html, /setInterval\(refresh, 2000\);/);
    assert.match(html, /@media \(max-width: [^)]+\) \{[^}]*\.pi-a \{ grid-template-columns: 1fr; \}/);
  });
});

describe("遠端 Agent page", () => {
  const status = (html: string) => html.match(/<section class="tile remote-status[\s\S]*?<\/section>/)?.[0] ?? "";

  it("drops the Local Tool block from 教室設定", () => {
    const html = renderPage(view({ localTools: { on: true, state: "connected", device: "ALICE-LAPTOP", displayName: "Alice", loginMethod: "nickname" as const } })).replace(/<script>[\s\S]*?<\/script>/g, "");
    assert.doesNotMatch(html, /data-local-tools|action="\/local-tools"|data-local-approval|data-local-commands|使用這台電腦/);
  });

  it("keeps 法鬥超人 patrolling in the page head", () => {
    const html = renderRemoteAgentPage(view());
    const head = html.match(/<header class="page-head pi-head">[\s\S]*?<\/header>/)?.[0] ?? "";
    assert.match(head, /<h2>遠端 Agent<\/h2>/);
    assert.match(head, /class="connection-mascot"/);
    assert.match(html, /<style id="mascot-patrol-fit">@keyframes mascot-walk-fit/);
  });

  it("puts the status bar on top: connection, computer, nickname, Project Folder, and the switch", () => {
    const local = { on: true, state: "connected" as const, device: "ALICE-LAPTOP", displayName: "Alice", loginMethod: "nickname" as const };
    const html = renderRemoteAgentPage(view({ localTools: local, projectFolder: "D:\\students\\alice\\weather" }));
    const bar = status(html);
    assert.ok(html.indexOf(bar) < html.indexOf("data-local-approval"), "the status bar comes first");
    assert.match(bar, /已連上，Agent 可以使用這台電腦。/);
    assert.match(bar, /電腦 <b>ALICE-LAPTOP<\/b>/);
    assert.match(bar, /暱稱 <b>Alice<\/b>/);
    assert.match(bar, /資料夾 <b>D:\\students\\alice\\weather<\/b>/);
    const form = bar.match(/<form class="remote-switch-row" method="post" action="\/local-tools">[\s\S]*?<\/form>/)?.[0] ?? "";
    assert.match(form, /<span>允許 Agent 使用這台電腦<\/span><button type="submit" name="on" value="0" role="switch" aria-checked="true" aria-label="允許 Agent 使用這台電腦" class="remote-switch" data-local-tools-switch><\/button>/);
    assert.doesNotMatch(bar, /MCP 授權頁/);
    assert.match(status(renderRemoteAgentPage(view({ localTools: local }))), /資料夾 <b>還沒選<\/b>/);
  });

  it("gives the switch its own fixed size, a centered knob, and its label on the same line", () => {
    const html = renderRemoteAgentPage(view({ localTools: { on: false, state: "off", device: "ALICE-LAPTOP" } }));
    const rule = html.match(/\.remote-switch \{[^}]*\}/)?.[0] ?? "";
    for (const part of ["width: 44px", "height: 26px", "min-width: 44px", "min-height: 26px", "max-height: 26px", "padding: 0", "flex: 0 0 44px"]) assert.ok(rule.includes(part), part);
    assert.match(html, /\.remote-switch::after \{[^}]*top: 50%;[^}]*transform: translateY\(-50%\)/);
    assert.match(html, /\.remote-switch-row \{[^}]*white-space: nowrap/);
  });

  it("shows the setup guidance when the switch is off", () => {
    const html = renderRemoteAgentPage(view({ localTools: { on: false, state: "off", device: "ALICE-LAPTOP", displayName: "Alice", loginMethod: "nickname" as const } }));
    const bar = status(html);
    assert.match(bar, /已關閉，Agent 不能使用這台電腦。/);
    assert.match(bar, /在 Agent 的 MCP 授權頁，請選暱稱，輸入 <b>Alice<\/b>（大小寫要一樣）。這台電腦會顯示為 <b>ALICE-LAPTOP<\/b>。/);
    assert.match(bar, /value="1" role="switch" aria-checked="false"/);
  });

  it("asks for a Classroom Connection before the switch", () => {
    const html = renderRemoteAgentPage(view({ connected: false, localTools: { on: false, state: "off", device: "ALICE-LAPTOP" } }));
    assert.match(status(html), /請先到「教室設定」按「連線」/);
  });

  it("shows a Local Tool Approval card with no default button, and the status poll swaps it and counts down without a reload", async () => {
    const approval = { id: "approval-1", tool: "write_file" as const, title: "寫入新檔案 a.py", body: "print(1)", folder: "D:\\lesson", device: "ALICE-LAPTOP", secondsLeft: 90, waiting: 2 };
    const local = { on: true, state: "connected" as const, device: "ALICE-LAPTOP", approval };
    const html = renderRemoteAgentPage(view({ localTools: local }));
    const block = html.match(/<section class="tile local-approval"[\s\S]*?<\/form><\/section>/)?.[0] ?? "";
    assert.ok(html.indexOf(status(html)) < html.indexOf(block), "the card comes after the status bar");
    assert.match(block, /Agent 想要：<strong>寫入新檔案 a\.py<\/strong>/);
    assert.match(block, /write_file/);
    assert.match(block, /ALICE-LAPTOP/);
    assert.match(block, /D:\\lesson/);
    assert.match(block, /<pre class="local-approval-body">print\(1\)<\/pre>/);
    assert.match(block, /<div class="local-approval-timer"><span data-approval-bar style="width: 75%"><\/span><\/div>/);
    assert.match(block, /<span data-approval-seconds>90<\/span> 秒後自動拒絕/);
    assert.match(block, /還有 2 個在排隊/);
    assert.match(block, /<button type="submit" name="decision" value="deny" class="local-approval-deny">拒絕<\/button><button type="submit" name="decision" value="approve" class="local-approval-approve">允許一次<\/button>/);
    assert.doesNotMatch(block, /autofocus|<input type="text"/);
    assert.match(renderRemoteAgentPage(view({ localTools: { ...local, approval: undefined } })), /<div data-local-approval hidden><\/div>/);

    const polled = modelStatus(view({ localTools: local }));
    assert.equal(polled.localTools?.approval?.key, "approval-1:2");
    assert.equal(polled.localTools?.approval?.secondsLeft, 90);
    assert.match(polled.localTools?.approval?.html ?? "", /data-approval-key="approval-1:2"/);

    const seconds = { textContent: "120" };
    const bar = { style: { width: "100%" } };
    const shownBlock = {
      outerHTML: "<old>",
      getAttribute: (name: string) => name === "data-approval-key" ? "approval-1:2" : null,
      querySelector: (selector: string) => selector === "[data-approval-seconds]" ? seconds : selector === "[data-approval-bar]" ? bar : null,
    };
    let next: unknown = polled;
    let tick!: () => Promise<void>;
    vm.runInNewContext(modelStatusScript, {
      settingsBusy: false,
      setTimeout(callback: typeof tick) { tick = callback; },
      document: { hidden: false, querySelectorAll: () => [], querySelector: (selector: string) => selector === "[data-local-approval]" ? shownBlock : null },
      fetch: async () => ({ ok: true, json: async () => next }),
    });
    await tick();
    assert.equal(seconds.textContent, "90");
    assert.equal(bar.style.width, "75%");
    assert.equal(shownBlock.outerHTML, "<old>");
    next = { ...polled, localTools: { ...polled.localTools, approval: null } };
    await tick();
    assert.equal(shownBlock.outerHTML, '<div data-local-approval hidden></div>');
  });

  it("marks an approval outside the Project Folder with 「專案資料夾外」 on the card", () => {
    const approval = { id: "approval-3", tool: "read_file" as const, title: "讀取檔案 C:\\Users\\alice\\Downloads\\data.csv", body: "C:\\Users\\alice\\Downloads\\data.csv", folder: "D:\\lesson", device: "ALICE-LAPTOP", secondsLeft: 90, waiting: 0, outside: true };
    const card = (shown: typeof approval) => renderRemoteAgentPage(view({ localTools: { on: true, state: "connected", device: "ALICE-LAPTOP", approval: shown } })).match(/<section class="tile local-approval[\s\S]*?<\/form><\/section>/)?.[0] ?? "";
    assert.match(card(approval), /<span class="remote-chip local-approval-outside">專案資料夾外<\/span>/);
    assert.match(card(approval), /Agent 想要：<strong>讀取檔案 C:\\Users\\alice\\Downloads\\data\.csv<\/strong>/);
    assert.doesNotMatch(card({ ...approval, outside: false }), /專案資料夾外/);
  });

  it("offers 自動允許 ▾ on the approval card, with an in-page reminder before it starts", () => {
    const approval = { id: "approval-1", tool: "bash" as const, title: "在 Git Bash 執行指令", body: "git push", folder: "D:\\lesson", device: "ALICE-LAPTOP", secondsLeft: 90, waiting: 0 };
    const html = renderRemoteAgentPage(view({ localTools: { on: true, state: "connected", device: "ALICE-LAPTOP", approval } }));
    const card = html.match(/<section class="tile local-approval[\s\S]*?<\/form><\/section>/)?.[0] ?? "";
    assert.match(card, /<summary[^>]*>自動允許 ▾<\/summary>/);
    const menu = [...card.matchAll(/<button type="button" role="menuitem" data-auto-approval="([^"]+)">([^<]+)<\/button>/g)].map(match => [match[1], match[2]]);
    assert.deepEqual(menu, [["10", "10 分鐘"], ["30", "30 分鐘"], ["until_off", "直到關閉開關"]]);
    assert.doesNotMatch(card, /local-approval-exception/);
    // The reminder is an in-page dialog, not a browser dialog, outside the part that the poll redraws.
    const dialog = html.match(/<dialog class="auto-dialog"[\s\S]*?<\/dialog>/)?.[0] ?? "";
    assert.ok(dialog && html.indexOf(dialog) > html.indexOf("</main>"));
    assert.match(dialog, /<form method="post" action="\/auto-approval-start"><input type="hidden" name="duration" value="10" data-auto-dialog-duration>/);
    assert.match(dialog, /網頁或電子郵件/);
    assert.match(dialog, /直接執行指令、寫入檔案、儲存圖片和使用我的工具。/);
    // ADR 0016: Local Tools can read the whole computer, so the reminder names the read risk.
    assert.match(dialog, /Agent 可以不問你就讀取這台電腦上的檔案（機密檔案除外），並把內容送到遠端。/);
    assert.match(dialog, /碰到機密檔案/);
    assert.match(dialog, /刪除專案資料夾以外的檔案/);
    assert.match(dialog, /<button type="button" data-auto-dialog-cancel>取消<\/button><button type="submit" class="auto-dialog-ok">確定打開<\/button>/);
    assert.doesNotMatch(html, /window\.confirm|[^.]confirm\(/);
    assert.match(html, /form\[action="\/auto-approval-start"\]/);
    assert.match(html, /showModal\(\)/);
  });

  it("turns the status bar purple during Auto Approval, with the time left and 停止自動允許, and shows the exception reason without 自動允許 ▾", () => {
    const approval = { id: "approval-2", tool: "bash" as const, title: "在 Git Bash 執行指令", body: "cat .env", folder: "D:\\lesson", device: "ALICE-LAPTOP", secondsLeft: 90, waiting: 0, exception: "碰到機密檔案" };
    const endsAt = Date.now() + 581_000;
    const local = { on: true, state: "connected" as const, device: "ALICE-LAPTOP", approval, autoApproval: { label: "10 分鐘", endsAt, secondsLeft: 581 } };
    const html = renderRemoteAgentPage(view({ localTools: local }));
    const bar = status(html);
    assert.match(bar, /<section class="tile remote-status is-auto"/);
    assert.match(bar, /自動允許中/);
    assert.match(bar, new RegExp(`<span class="remote-auto-time" data-auto-ends-at="${endsAt}">剩 9:41</span>`));
    assert.match(bar, /<form method="post" action="\/auto-approval-stop"><button type="submit" class="remote-auto-stop">停止自動允許<\/button><\/form>/);
    assert.match(html, /--auto: light-dark\(#7c3aed, #a78bfa\)/);
    const card = html.match(/<section class="tile local-approval[\s\S]*?<\/form><\/section>/)?.[0] ?? "";
    assert.match(card, /class="tile local-approval is-exception"/);
    assert.match(card, /自動允許期間仍要確認：<b>碰到機密檔案<\/b>/);
    assert.doesNotMatch(card, /自動允許 ▾/);
    // The time left changes every second; the poll key does not, so the bar is not redrawn each poll.
    const later = { ...local, autoApproval: { ...local.autoApproval, secondsLeft: 570 } };
    assert.equal(modelStatus(view({ localTools: later })).localTools?.status.key, modelStatus(view({ localTools: local })).localTools?.status.key);
    assert.notEqual(modelStatus(view({ localTools: { ...local, autoApproval: undefined } })).localTools?.status.key, modelStatus(view({ localTools: local })).localTools?.status.key);
    assert.notEqual(modelStatus(view({ localTools: { ...local, autoApproval: undefined } })).localTools?.approval?.key, modelStatus(view({ localTools: local })).localTools?.approval?.key);
    const untilOff = status(renderRemoteAgentPage(view({ localTools: { ...local, autoApproval: { label: "直到關閉開關" } } })));
    assert.match(untilOff, /<span class="remote-auto-time">直到關閉開關<\/span>/);
    assert.match(APPROVAL_METHOD_LABELS.auto, /自動允許/);
  });

  it("redraws the status bar when the switch or the connection changes", async () => {
    const local = { on: false, state: "off" as const, device: "ALICE-LAPTOP", displayName: "Alice", loginMethod: "nickname" as const };
    const first = modelStatus(view({ localTools: local })).localTools?.status;
    const shownBar = { outerHTML: "<old>", getAttribute: (name: string) => name === "data-status-key" ? first?.key ?? "" : null };
    let next: unknown = modelStatus(view({ localTools: local }));
    let tick!: () => Promise<void>;
    vm.runInNewContext(modelStatusScript, {
      settingsBusy: false,
      setTimeout(callback: typeof tick) { tick = callback; },
      document: { hidden: false, querySelectorAll: () => [], querySelector: (selector: string) => selector === "[data-remote-status]" ? shownBar : null },
      fetch: async () => ({ ok: true, json: async () => next }),
    });
    await tick();
    assert.equal(shownBar.outerHTML, "<old>");
    next = modelStatus(view({ localTools: { ...local, on: true, state: "connected" } }));
    await tick();
    assert.match(shownBar.outerHTML, /已連上，Agent 可以使用這台電腦。/);
    assert.match(shownBar.outerHTML, /aria-checked="true"/);
  });

  it("cuts a long Local Tool Approval body on the page and in each status poll, and marks the cut", () => {
    const body = `${"a".repeat(10_000)}TAIL-SHOULD-NOT-SHOW`;
    const approval = { id: "approval-1", tool: "bash" as const, title: "在 Git Bash 執行指令", body, folder: "D:\lesson", device: "ALICE-LAPTOP", secondsLeft: 97, waiting: 0 };
    const local = { on: true, state: "connected" as const, device: "ALICE-LAPTOP", approval };
    const polled = modelStatus(view({ localTools: local })).localTools?.approval?.html ?? "";
    for (const html of [renderRemoteAgentPage(view({ localTools: local })), polled]) {
      assert.doesNotMatch(html, /TAIL-SHOULD-NOT-SHOW/);
      assert.match(html, /太長/);
      assert.match(html, /10,020/);
    }
    assert.ok(polled.length < 12_000, String(polled.length));
    const short = renderRemoteAgentPage(view({ localTools: { ...local, approval: { ...approval, body: "ls -la" } } }));
    assert.match(short, /<pre class="local-approval-body">ls -la<\/pre>/);
    assert.doesNotMatch(short, /顯示全部/);
  });

  it("a cut approval body has 「顯示全部」, which loads the full body of that approval into the page", async () => {
    const body = `${"a".repeat(10_000)}TAIL`;
    const approval = { id: "approval-7", tool: "bash" as const, title: "在 Git Bash 執行指令", body, folder: "D:\lesson", device: "ALICE-LAPTOP", secondsLeft: 97, waiting: 0 };
    const html = renderRemoteAgentPage(view({ localTools: { on: true, state: "connected" as const, device: "ALICE-LAPTOP", approval } }));
    assert.match(html, /<button type="button" class="local-approval-full" data-approval-full="approval-7">顯示全部<\/button>/);
    assert.match(html, /addEventListener\("click"/);
    let onClick!: (event: unknown) => Promise<void>;
    const pre = { textContent: "cut" };
    let removed = false;
    const button = {
      getAttribute: (name: string) => name === "data-approval-full" ? "approval-7" : null,
      closest: (selector: string) => selector === "[data-local-approval]" ? { querySelector: (inner: string) => inner === ".local-approval-body" ? pre : null } : null,
      remove() { removed = true; },
    };
    const requested: string[] = [];
    vm.runInNewContext(approvalFullScript, {
      encodeURIComponent,
      document: { addEventListener(type: string, listener: typeof onClick) { if (type === "click") onClick = listener; } },
      fetch: async (url: string) => { requested.push(url); return { ok: true, json: async () => ({ id: "approval-7", body }) }; },
    });
    await onClick({ target: { closest: (selector: string) => selector === "[data-approval-full]" ? button : null } });
    assert.deepEqual(requested, ["/local-tool-approval-body?id=approval-7"]);
    assert.equal(pre.textContent, body);
    assert.equal(removed, true);
  });

  it("sends the page's actions without a reload and keeps them on this page", () => {
    const html = renderRemoteAgentPage(view({ localTools: { on: true, state: "connected", device: "ALICE-LAPTOP" } }));
    assert.match(html, /form\[action="\/local-tools"\], form\[action="\/local-tool-approval"\], form\[action="\/remote-agent-log-stop"\]/);
    assert.match(html, /"X-Remote-Agent": "1"/);
  });

  it("never says Agent Builder on any page", () => {
    const approval = { id: "a", tool: "bash" as const, title: "在 Git Bash 執行指令", body: "ls", folder: "D:\\lesson", device: "ALICE-LAPTOP", secondsLeft: 9, waiting: 0 };
    for (const local of [{ on: false, state: "off" as const, device: "ALICE-LAPTOP", displayName: "Alice", loginMethod: "nickname" as const }, { on: true, state: "connected" as const, device: "ALICE-LAPTOP", approval, log: { entries: [{ id: "c", tool: "bash", target: "ls", state: "running" as const, approval: "approved" as const, startedAt: 0 }], dropped: 0 } }]) {
      for (const html of [renderPage(view({ localTools: local })), renderRemoteAgentPage(view({ localTools: local })), renderInspectorPage({ recording: false, captures: [], dropped: 0 })]) {
        assert.doesNotMatch(html, /Agent Builder/);
      }
    }
  });
});

describe("Remote Agent Log on the 遠端 Agent page", () => {
  const at = Date.UTC(2026, 11, 3, 6, 4, 5);
  const entries: RemoteAgentLogEntry[] = [
    { id: "log-9", tool: "bash", target: "python <main>.py", startedAt: at, state: "running", approval: "approved" },
    { id: "log-8", tool: "bash", target: "python main.py", startedAt: at, endedAt: at + 1_200, state: "error", approval: "approved", exitCode: 1, reply: { ok: true, result: { exit_code: 1, stdout: "正在抓取\n", stderr: "KeyError: 'daily'\n" } } },
    { id: "log-7", tool: "write_file", target: "main.py", startedAt: at, endedAt: at, state: "done", approval: "approved", written: { content: "a\nc\n", before: "a\nb\n", created: false }, reply: { ok: true, result: { path: "main.py", created: false } } },
    { id: "log-6", tool: "write_file", target: "new.py", startedAt: at, endedAt: at, state: "denied", approval: "denied", written: { content: "x = 1\n", created: true }, reply: { ok: false, error: "denied", message: "學生拒絕了，沒有寫入檔案。" } },
    { id: "log-5", tool: "save_image", target: "images/cat 1.png", startedAt: at, endedAt: at, state: "done", approval: "timeout", reply: { ok: true, result: { path: "images/cat 1.png" } } },
    { id: "log-4", tool: "read_file", target: "main.py", startedAt: at, endedAt: at, state: "done", approval: "none", reply: { ok: true, result: { path: "main.py", content: "first\nsecond <b>\n", truncated: false } } },
    { id: "log-3", tool: "read_file", target: ".env", startedAt: at, endedAt: at, state: "refused", approval: "refused", reply: { ok: false, error: "secret_file", message: "「.env」是機密檔案（例如金鑰或密碼設定），Local Tool 不會讀取它。" } },
    { id: "log-2", tool: "list_files", target: ".", startedAt: at, endedAt: at, state: "done", approval: "none", reply: { ok: true, result: { path: ".", entries: [{ name: "data", type: "folder" }, { name: "main.py", type: "file" }] } } },
    { id: "log-1", tool: "local_status", target: "", startedAt: at, endedAt: at, state: "done", approval: "none", reply: { ok: true, result: { os: "Windows 11", shell: { name: "Git Bash", available: true }, project_folder: "D:\\alice", python: "Python 3.12.7" } } },
  ];
  const local = (log = { entries, dropped: 0 }) => ({ on: true, state: "connected" as const, device: "ALICE-LAPTOP", log });
  const list = (html: string) => html.match(/<section class="tile log-list"[\s\S]*?<\/section>/)?.[0] ?? "";
  const detail = (html: string) => html.match(/<section class="tile log-detail"[\s\S]*?<\/section>/)?.[0] ?? "";
  const detailOf = (id: string) => {
    const answer = remoteAgentLogEntryResponse(view({ localTools: local() }), id);
    assert.equal(answer.status, 200);
    return (answer.body as { html: string }).html;
  };

  it("lists each entry newest first with the tool, the target, a state badge and the time, and says that closing VansPod clears it", () => {
    const html = renderRemoteAgentPage(view({ localTools: local() }));
    const rows = [...list(html).matchAll(/<button type="button" class="log-row[^"]*" data-log-entry="([^"]+)"[\s\S]*?<\/button>/g)];
    assert.deepEqual(rows.map(row => row[1]), entries.map(entry => entry.id));
    assert.match(html, /<h3>遠端 Agent 紀錄<\/h3>/);
    assert.match(list(html), /aria-label="遠端 Agent 紀錄"/);
    assert.match(rows[0]![0], /執行指令/);
    assert.match(rows[0]![0], /python &lt;main&gt;\.py/);
    assert.match(rows[0]![0], /執行中/);
    assert.match(rows[0]![0], /14:04:05|\d\d:\d\d:\d\d/);
    assert.match(rows[1]![0], /結束代碼 1/);
    assert.match(rows[6]![0], /讀取檔案/);
    assert.match(html, /關掉 VansPod 就清除/);
    assert.match(list(renderRemoteAgentPage(view({ localTools: local({ entries, dropped: 12 }) }))), /較早的 12 筆紀錄已經丟掉了/);
    assert.match(list(renderRemoteAgentPage(view({ localTools: local({ entries: [], dropped: 0 }) }))), /Agent 還沒有使用這台電腦/);
  });

  it("shows the newest entry on the right, and marks how each entry was approved", () => {
    const html = renderRemoteAgentPage(view({ localTools: local() }));
    assert.match(list(html), /data-log-entry="log-9"[^>]*aria-selected="true"/);
    assert.match(detail(html), /data-log-detail data-entry-id="log-9"/);
    const labels = entries.map(entry => detailOf(entry.id).match(/<span class="log-approval[^"]*">([^<]+)<\/span>/)?.[1]);
    assert.deepEqual(labels, ["你允許了", "你允許了", "你允許了", "你拒絕了", "時間到", "不需確認", "VansPod 拒絕", "不需確認", "不需確認"]);
  });

  it("bash: shows the command, stdout, stderr in red, the exit code and how long it took; a running command has 停止", () => {
    const ended = detailOf("log-8");
    assert.match(ended, /<span class="log-cmd">python main\.py<\/span>/);
    assert.match(ended, /正在抓取/);
    assert.match(ended, /<span class="log-err">KeyError: &#39;daily&#39;\n<\/span>|<span class="log-err">KeyError: 'daily'\n<\/span>/);
    assert.match(ended, /結束代碼 1/);
    assert.match(ended, /花了 1\.2 秒/);
    assert.doesNotMatch(ended, /remote-agent-log-stop/);
    const running = detailOf("log-9");
    assert.match(running, /<form method="post" action="\/remote-agent-log-stop"><input type="hidden" name="id" value="log-9"><button type="submit" class="remote-agent-log-stop">停止<\/button><\/form>/);
  });

  it("read_file: shows what the Agent read with line numbers", () => {
    const html = detailOf("log-4");
    assert.match(html, /<span class="log-ln">1<\/span>first\n<span class="log-ln">2<\/span>second &lt;b&gt;/);
  });

  it("write_file: marks the added and removed lines of a changed file, and a new file as all added", () => {
    const changed = detailOf("log-7");
    assert.match(changed, /<span class="log-del">-b<\/span>/);
    assert.match(changed, /<span class="log-add">\+c<\/span>/);
    const denied = detailOf("log-6");
    assert.match(denied, /<span class="log-add">\+x = 1<\/span>/);
    assert.match(denied, /學生拒絕了，沒有寫入檔案。/);
  });

  it("write_file and bash on a Secret File: says that the content or the output is not shown", () => {
    const write: RemoteAgentLogEntry = { id: "log-12", tool: "write_file", target: ".env", secret: true, startedAt: at, endedAt: at, state: "denied", approval: "denied", reply: { ok: false, error: "denied", message: "學生拒絕了，沒有寫入檔案。" } };
    const bash: RemoteAgentLogEntry = { id: "log-13", tool: "bash", target: "cat .env", secret: true, startedAt: at, endedAt: at + 1_200, state: "done", approval: "approved", exitCode: 0, reply: { ok: true, result: { exit_code: 0 } } };
    const html = (entry: RemoteAgentLogEntry) => detail(renderRemoteAgentPage(view({ localTools: local({ entries: [entry], dropped: 0 }) })));
    assert.match(html(write), /<dd>\.env<\/dd>/);
    assert.match(html(write), /這是機密檔案，不顯示內容/);
    assert.match(html(write), /學生拒絕了，沒有寫入檔案。/);
    assert.match(html(bash), /<span class="log-cmd">cat \.env<\/span>/);
    assert.match(html(bash), /花了 1\.2 秒・指令碰到機密檔案，不顯示輸出。Agent 有收到輸出/);
    assert.doesNotMatch(detailOf("log-8") + detailOf("log-7"), /機密檔案/);
  });

  it("marks a call outside the Project Folder with 「專案資料夾外」 in the list and the details, with the full path", () => {
    const outside: RemoteAgentLogEntry = { id: "log-11", tool: "read_file", target: "C:\\Users\\alice\\Downloads\\data.csv", outside: true, startedAt: at, endedAt: at, state: "done", approval: "approved", reply: { ok: true, result: { path: "C:\\Users\\alice\\Downloads\\data.csv", content: "a,b\n", truncated: false } } };
    const html = renderRemoteAgentPage(view({ localTools: local({ entries: [outside, ...entries], dropped: 0 }) }));
    const rows = [...list(html).matchAll(/<button type="button" class="log-row[^"]*" data-log-entry="([^"]+)"[\s\S]*?<\/button>/g)];
    assert.match(rows[0]![0], /<span class="log-outside">專案資料夾外<\/span>/);
    assert.match(rows[0]![0], /C:\\Users\\alice\\Downloads\\data\.csv/);
    assert.ok(rows.slice(1).every(row => !row[0].includes("專案資料夾外")), "a call inside has no mark");
    assert.match(detail(html), /<span class="log-outside">專案資料夾外<\/span>/);
    assert.match(detail(html), /<dd>C:\\Users\\alice\\Downloads\\data\.csv<\/dd>/);
    assert.doesNotMatch(detailOf("log-4"), /專案資料夾外/);
  });

  it("save_image: reads the image from the disk, says when the file is gone, and that generate_image made it", () => {
    const html = detailOf("log-5");
    assert.match(html, /<img class="log-image" data-log-image src="\/remote-agent-image\?path=images%2Fcat%201\.png" alt="images\/cat 1\.png">/);
    assert.match(html, /<p class="hint" data-log-image-missing hidden>檔案已經不在了<\/p>/);
    assert.match(html, /generate_image/);
    assert.match(renderRemoteAgentPage(view({ localTools: local() })), /data-log-image-missing/);
  });

  it("list_files and local_status: show the list and the information that the Agent received; a refusal shows its reason", () => {
    const listed = detailOf("log-2");
    assert.match(listed, /data\//);
    assert.match(listed, /main\.py/);
    const status = detailOf("log-1");
    assert.match(status, /Windows 11/);
    assert.match(status, /Python 3\.12\.7/);
    assert.match(status, /D:\\alice/);
    assert.match(detailOf("log-3"), /「\.env」是機密檔案/);
  });

  it("has a filter chip with a count for 全部, 讀取, 寫入, 指令, 圖片, 自動允許 and 需要注意, and no row of statistics", () => {
    const html = renderRemoteAgentPage(view({ localTools: local() }));
    const chips = [...html.matchAll(/<button type="button" class="log-filter([^"]*)" data-log-filter="([^"]+)"[^>]*>([^<]+)<span class="log-filter-count">(\d+)<\/span><\/button>/g)];
    assert.deepEqual(chips.map(chip => [chip[2], chip[3], Number(chip[4])]), [
      ["all", "全部", 9], ["read", "讀取", 4], ["write", "寫入", 2], ["bash", "指令", 2], ["image", "圖片", 1], ["auto", "自動允許", 0], ["attention", "需要注意", 3],
    ]);
    assert.equal(chips.find(chip => chip[2] === "attention")?.[1], " has-attention");
    assert.equal(chips.find(chip => chip[2] === "all")?.[1], "");
    assert.doesNotMatch(html, /log-stats|c-stats/);
    const calm = renderRemoteAgentPage(view({ localTools: local({ entries: entries.filter(entry => ["done", "running"].includes(entry.state)), dropped: 0 }) }));
    assert.match(calm, /class="log-filter" data-log-filter="attention"[^>]*>需要注意<span class="log-filter-count">0</);
  });

  it("marks each row with its approval method, its tool group and the filters it matches", () => {
    const html = renderRemoteAgentPage(view({ localTools: local() }));
    const row = (id: string) => list(html).match(new RegExp(`<button [^>]*data-log-entry="${id}"[^>]*>`))?.[0] ?? "";
    assert.match(row("log-8"), /data-approval="approved"/);
    assert.match(row("log-8"), /data-tool-group="bash"/);
    assert.match(row("log-8"), /data-log-filters="all bash attention"/);
    assert.match(row("log-5"), /data-approval="timeout"[^>]*data-tool-group="image"[^>]*data-log-filters="all image"/);
    assert.match(row("log-1"), /data-approval="none"[^>]*data-tool-group="read"[^>]*data-log-filters="all read"/);
  });

  it("the 自動允許 filter matches the calls that Auto Approval approved, and their label is 自動允許", () => {
    const auto: RemoteAgentLogEntry = { id: "log-10", tool: "bash", target: "git push", startedAt: at, endedAt: at, state: "done", approval: "auto", exitCode: 0, reply: { ok: true, result: { exit_code: 0, stdout: "", stderr: "" } } };
    const html = renderRemoteAgentPage(view({ localTools: local({ entries: [auto, ...entries], dropped: 0 }) }));
    assert.match(list(html), /data-log-entry="log-10"[^>]*data-approval="auto"[^>]*data-log-filters="all bash auto"/);
    assert.match(html, /data-log-filter="auto"[^>]*>自動允許<span class="log-filter-count">1</);
    assert.match(detail(html), /<span class="log-approval auto">自動允許<\/span>/);
  });

  it("answers 404 for an entry that is not in the log", () => {
    assert.equal(remoteAgentLogEntryResponse(view({ localTools: local() }), "log-404").status, 404);
  });

  it("the status poll redraws the list only when an entry is added or changes", async () => {
    const polled = modelStatus(view({ localTools: local() }));
    const key = polled.localTools?.log?.key ?? "";
    assert.match(polled.localTools?.log?.html ?? "", /data-log-entry="log-9"/);
    const shownList = { getAttribute: (name: string) => name === "data-log-key" ? key : null };
    let next: unknown = polled;
    let tick!: () => Promise<void>;
    const redrawn: Array<{ html: string; filters: string }> = [];
    vm.runInNewContext(modelStatusScript, {
      settingsBusy: false,
      replaceRemoteAgentLog(log: { html: string; filters: string }) { redrawn.push(log); },
      setTimeout(callback: typeof tick) { tick = callback; },
      document: { hidden: false, querySelectorAll: () => [], querySelector: (selector: string) => selector === "[data-log-list]" ? shownList : null },
      fetch: async () => ({ ok: true, json: async () => next }),
    });
    await tick();
    assert.equal(redrawn.length, 0);
    next = modelStatus(view({ localTools: local({ entries: [{ ...entries[0]!, state: "stopped" }, ...entries.slice(1)], dropped: 0 }) }));
    await tick();
    assert.equal(redrawn.length, 1);
    assert.match(redrawn[0]!.html, /已停止/);
    assert.match(redrawn[0]!.filters, /data-log-filter="attention"[^>]*>需要注意<span class="log-filter-count">4</);
  });
});

describe("Remote Agent Log in the browser", () => {
  const at = Date.UTC(2026, 11, 3, 6, 4, 5);
  const entry = (n: number, tool = "read_file", state: RemoteAgentLogEntry["state"] = "done"): RemoteAgentLogEntry =>
    ({ id: `log-${n}`, tool, target: `file-${n}.py`, startedAt: at + n, endedAt: at + n, state, approval: "none" });
  const logOf = (...items: RemoteAgentLogEntry[]) => ({ entries: items.slice().reverse(), dropped: 0 });
  const local = (log: { entries: RemoteAgentLogEntry[]; dropped: number }) => ({ on: true, state: "connected" as const, device: "ALICE-LAPTOP", log });
  const thirty = Array.from({ length: 30 }, (_, index) => entry(index + 1, index % 3 === 0 ? "bash" : "read_file"));

  // A small stand-in for the browser page. A row is 50px high and the notice of new entries is 30px high.
  class FakeElement {
    attrs = new Map<string, string>();
    children: FakeElement[] = [];
    parent: FakeElement | null = null;
    hidden = false;
    scrollTop = 0;
    scrolledTo: unknown = null;
    text = "";
    style = { props: new Map<string, string>(), setProperty(name: string, value: string) { this.props.set(name, value); } };
    constructor(readonly page: FakePage, attrs: Record<string, string>, readonly height = 0) {
      for (const [name, value] of Object.entries(attrs)) this.attrs.set(name, value);
      this.hidden = this.attrs.has("hidden");
    }
    getAttribute(name: string) { return this.attrs.get(name) ?? null; }
    setAttribute(name: string, value: string) { this.attrs.set(name, String(value)); }
    matches(selector: string) { const name = /^\[([\w-]+)\]$/.exec(selector)?.[1]; return name !== undefined && this.attrs.has(name); }
    closest(selector: string): FakeElement | null { return this.matches(selector) ? this : this.parent?.closest(selector) ?? null; }
    querySelectorAll(selector: string): FakeElement[] { return this.children.flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]); }
    querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null; }
    get offsetHeight() { return this.hidden ? 0 : this.height; }
    get offsetTop() {
      let top = 0;
      for (const child of this.parent?.children ?? []) { if (child === this) break; top += child.offsetHeight; }
      return top;
    }
    get isConnected(): boolean { return this.page.root === this || (this.parent?.isConnected ?? false); }
    remove() { this.parent?.children.splice(this.parent.children.indexOf(this), 1); this.parent = null; }
    append(child: FakeElement) { child.parent = this; this.children.push(child); }
    insertAdjacentHTML(where: string, html: string) {
      assert.equal(where, "afterbegin");
      const element = this.page.parse(html);
      element.parent = this;
      this.children.unshift(element);
    }
    scrollTo(options: unknown) { this.scrolledTo = options; }
    getBoundingClientRect() { return { top: 100 }; }
    set outerHTML(html: string) {
      const parent = this.parent!;
      const element = this.page.parse(html);
      element.parent = parent;
      parent.children[parent.children.indexOf(this)] = element;
      this.parent = null;
    }
  }

  class FakePage {
    root: FakeElement;
    handlers: Array<{ type: string; handler: (event: { target: FakeElement }) => void }> = [];
    resize: Array<() => void> = [];
    window = { innerHeight: 900, scrollY: 0, addEventListener: (type: string, handler: () => void) => { if (type === "resize") this.resize.push(handler); } };
    context: Record<string, unknown>;
    constructor(html: string) {
      this.root = new FakeElement(this, {});
      const filters = html.match(/<div class="log-filters"[\s\S]*?<\/div>/)![0];
      const split = new FakeElement(this, attributes(html.match(/<div class="log-split"[^>]*>/)![0]));
      split.append(this.parse(html.match(/<section class="tile log-list"[\s\S]*?<\/section>/)![0]));
      split.append(new FakeElement(this, { "data-log-detail": "", "data-entry-key": "" }));
      this.root.append(this.parse(filters));
      this.root.append(split);
      const document = {
        querySelector: (selector: string) => this.root.querySelector(selector),
        querySelectorAll: (selector: string) => this.root.querySelectorAll(selector),
        addEventListener: (type: string, handler: (event: { target: FakeElement }) => void) => { this.handlers.push({ type, handler }); },
      };
      this.context = { document, window: this.window, fetch: async () => ({ ok: false }) };
      vm.runInNewContext(remoteAgentLogScript, this.context);
    }
    /** The outer tag and every button or paragraph in it. */
    parse(html: string): FakeElement {
      const [outer, ...inner] = [...html.matchAll(/<(section|div|button|p)\b[^>]*>/g)].map(tag => tag[0]);
      const element = new FakeElement(this, attributes(outer!), outer!.includes("data-log-entry") ? 50 : outer!.includes("data-log-new") ? 30 : 0);
      element.text = html.replace(/<[^>]+>/g, "");
      for (const tag of inner) element.append(new FakeElement(this, attributes(tag), tag.includes("data-log-entry") ? 50 : 0));
      return element;
    }
    get list() { return this.root.querySelector("[data-log-list]")!; }
    rows() { return this.list.querySelectorAll("[data-log-entry]").filter(row => !row.hidden).map(row => row.getAttribute("data-log-entry")); }
    row(id: string) { return this.list.querySelectorAll("[data-log-entry]").find(row => row.getAttribute("data-log-entry") === id)!; }
    chip(id: string) { return this.root.querySelectorAll("[data-log-filter]").find(chip => chip.getAttribute("data-log-filter") === id)!; }
    notice() { return this.list.querySelector("[data-log-new]"); }
    fire(type: string, target: FakeElement) { for (const item of this.handlers) if (item.type === type) item.handler({ target }); }
    poll(log: { entries: RemoteAgentLogEntry[]; dropped: number }) {
      const status = modelStatus(view({ localTools: local(log) })).localTools!.log!;
      (this.context.replaceRemoteAgentLog as (value: unknown) => void)(status);
    }
  }

  function attributes(tag: string): Record<string, string> {
    return Object.fromEntries([...tag.matchAll(/\s([\w-]+)(?:="([^"]*)")?/g)].map(match => [match[1]!, match[2] ?? ""]));
  }

  const pageOf = (log: { entries: RemoteAgentLogEntry[]; dropped: number }) => new FakePage(renderRemoteAgentPage(view({ localTools: local(log) })));

  it("a filter chip shows only its rows, and says when no row matches", () => {
    const page = pageOf(logOf(entry(1), entry(2, "write_file"), entry(3, "bash", "error"), entry(4, "write_file")));
    page.fire("click", page.chip("write"));
    assert.deepEqual(page.rows(), ["log-4", "log-2"]);
    assert.equal(page.chip("write").getAttribute("aria-pressed"), "true");
    assert.equal(page.chip("all").getAttribute("aria-pressed"), "false");
    page.fire("click", page.chip("attention"));
    assert.deepEqual(page.rows(), ["log-3"]);
    page.fire("click", page.chip("image"));
    assert.deepEqual(page.rows(), []);
    assert.equal(page.list.querySelector("[data-log-none]")!.hidden, false);
    page.poll(logOf(entry(1), entry(2, "write_file"), entry(3, "bash", "error"), entry(4, "write_file"), entry(5)));
    assert.deepEqual(page.rows(), [], "a redraw keeps the chosen chip");
    assert.equal(page.chip("image").getAttribute("aria-pressed"), "true");
  });

  it("at the top of the list, a new entry appears directly", () => {
    const page = pageOf(logOf(...thirty));
    page.poll(logOf(...thirty, entry(31)));
    assert.equal(page.rows()[0], "log-31");
    assert.equal(page.list.scrollTop, 0);
    assert.equal(page.notice(), null);
  });

  it("scrolled down, a new entry keeps the row in view in its place and shows ↑ N 筆新的動作; a click scrolls smoothly to the top", () => {
    const page = pageOf(logOf(...thirty));
    page.list.scrollTop = 120;
    page.poll(logOf(...thirty, entry(31)));
    page.poll(logOf(...thirty, entry(31), entry(32)));
    const row = page.row("log-28");
    assert.equal(row.offsetTop - page.list.scrollTop, -20);
    assert.equal(page.notice()?.text, "↑ 2 筆新的動作");
    page.fire("click", page.notice()!);
    assert.deepEqual({ ...page.list.scrolledTo as object }, { top: 0, behavior: "smooth" });
    assert.equal(page.notice(), null);
  });

  it("the notice goes away when the student scrolls back to the top, but not for a late scroll of a replaced list", () => {
    const page = pageOf(logOf(...thirty));
    page.list.scrollTop = 120;
    page.poll(logOf(...thirty, entry(31)));
    const replaced = page.list;
    page.poll(logOf(...thirty, entry(31), entry(32, "write_file", "running")));
    replaced.scrollTop = 0;
    page.fire("scroll", replaced);
    page.poll(logOf(...thirty, entry(31), entry(32, "write_file", "error")));
    assert.equal(page.notice()?.text, "↑ 2 筆新的動作");
    page.list.scrollTop = 0;
    page.fire("scroll", page.list);
    assert.equal(page.notice(), null);
    page.poll(logOf(...thirty, entry(31), entry(32, "write_file", "done")));
    assert.equal(page.notice(), null);
  });

  it("the list and the details fill the window to the bottom, and are at least 320px high", () => {
    const page = pageOf(logOf(...thirty));
    const split = page.root.querySelector("[data-log-split]")!;
    assert.equal(split.style.props.get("--log-height"), "784px");
    page.window.innerHeight = 300;
    for (const handler of page.resize) handler();
    assert.equal(split.style.props.get("--log-height"), "320px");
  });
});
