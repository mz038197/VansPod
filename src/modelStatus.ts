export const modelStatusScript = `
  async function refreshModelStatus() {
    try {
      if (!document.hidden && !settingsBusy) {
        var response = await fetch("/model-status", { cache: "no-store" });
        if (!response.ok) throw new Error("status unavailable");
        var status = await response.json();
        // A settings action redraws the whole page; never paint an older answer over it.
        if (!settingsBusy) applyModelStatus(status);
      }
    } catch (error) {}
    setTimeout(refreshModelStatus, 1000);
  }
  function applyModelStatus(status) {
    // The connection changed outside this page (browser callback, 取消, timeout): draw the new state.
    var shownConnection = document.querySelector("[data-connection-key]");
    if (shownConnection && typeof status.connection === "string" && shownConnection.getAttribute("data-connection-key") !== status.connection) {
      location.reload();
      return;
    }
    if (status.localTools) {
      var statusBar = document.querySelector("[data-remote-status]");
      var remoteStatus = status.localTools.status;
      if (statusBar && remoteStatus && (statusBar.getAttribute("data-status-key") || "") !== remoteStatus.key) statusBar.outerHTML = remoteStatus.html;
      var logList = document.querySelector("[data-log-list]");
      var log = status.localTools.log;
      if (logList && log && (logList.getAttribute("data-log-key") || "") !== log.key && typeof replaceRemoteAgentLog === "function") replaceRemoteAgentLog(log);
      var approvalBlock = document.querySelector("[data-local-approval]");
      if (approvalBlock) {
        var approval = status.localTools.approval;
        if ((approvalBlock.getAttribute("data-approval-key") || null) !== (approval ? approval.key : null)) {
          approvalBlock.outerHTML = approval ? approval.html : '<div data-local-approval hidden></div>';
        } else if (approval) {
          var seconds = approvalBlock.querySelector("[data-approval-seconds]");
          if (seconds) seconds.textContent = String(approval.secondsLeft);
          var bar = approvalBlock.querySelector("[data-approval-bar]");
          if (bar) bar.style.width = approval.bar;
        }
      }
    }
    document.querySelectorAll("[data-client-light]").forEach(function (light) {
      var next = status.lights[light.getAttribute("data-client-light")];
      if (!next || (light.className === next.className && light.title === next.status)) return;
      light.className = next.className;
      light.title = next.status;
      light.setAttribute("aria-label", next.status);
    });
    if (status.traffic) document.querySelectorAll("[data-client-flow]").forEach(function (flow) {
      flow.classList.toggle("flowing", status.traffic[flow.getAttribute("data-client-flow")] === true);
    });
    // Before the student connects, the model card is hidden and the Connection Gate holds the restart reminder.
    var card = document.querySelector('[data-setting="模型"]') || document.querySelector('[data-setting="連線"].connection-gate');
    if (!card) return;
    var banner = card.querySelector(".model-update");
    var holder = document.createElement("template");
    holder.innerHTML = status.restart;
    var updated = holder.content.firstElementChild;
    if (typeof refreshClassroomRestart === 'function') refreshClassroomRestart(status.restart);
    if (document.querySelector('[data-classroom-restart]')) return;
    if (banner?.getAttribute("data-restart-clients") === updated?.getAttribute("data-restart-clients")) return;
    if (banner && updated) banner.replaceWith(updated);
    else if (banner) banner.remove();
    else if (updated) card.querySelector(".settings-actions").before(updated);
  }
  setTimeout(refreshModelStatus, 1000);
`;

// 「顯示全部」 on a cut Local Tool Approval body: loads the full body of that approval once.
// The status poll redraws the block only when the shown approval changes, so the full body stays.
export const approvalFullScript = `
  document.addEventListener("click", async function (event) {
    var button = event.target && event.target.closest && event.target.closest("[data-approval-full]");
    if (!button) return;
    try {
      var response = await fetch("/local-tool-approval-body?id=" + encodeURIComponent(button.getAttribute("data-approval-full")), { cache: "no-store" });
      if (!response.ok) return;
      var answer = await response.json();
      var block = button.closest("[data-local-approval]");
      var pre = block && block.querySelector(".local-approval-body");
      if (pre) pre.textContent = answer.body;
      button.remove();
    } catch (error) {}
  });
`;
