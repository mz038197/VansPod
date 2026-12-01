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
    if (status.localTools) {
      var localState = document.querySelector("[data-local-tools-state]");
      if (localState && localState.textContent !== status.localTools.text) localState.textContent = status.localTools.text;
      var localSwitch = document.querySelector("[data-local-tools-switch]");
      if (localSwitch && localSwitch.getAttribute("aria-checked") !== String(status.localTools.on)) {
        localSwitch.setAttribute("aria-checked", String(status.localTools.on));
        localSwitch.value = status.localTools.on ? "0" : "1";
        localSwitch.textContent = status.localTools.on ? "開" : "關";
        localSwitch.classList.toggle("on", status.localTools.on);
      }
      var commandList = document.querySelector("[data-local-commands]");
      var commands = status.localTools.commands;
      if (commandList && commands && (commandList.getAttribute("data-commands-key") || "") !== commands.key) commandList.outerHTML = commands.html;
      var approvalBlock = document.querySelector("[data-local-approval]");
      if (approvalBlock) {
        var approval = status.localTools.approval;
        if ((approvalBlock.getAttribute("data-approval-key") || null) !== (approval ? approval.key : null)) {
          approvalBlock.outerHTML = approval ? approval.html : '<div data-local-approval hidden></div>';
        } else if (approval) {
          var seconds = approvalBlock.querySelector("[data-approval-seconds]");
          if (seconds) seconds.textContent = String(approval.secondsLeft);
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
    var card = document.querySelector('[data-setting="模型"]');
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
