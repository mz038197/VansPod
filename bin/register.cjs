// Register a packaged install without starting the classroom service. A source
// checkout has not been compiled during npm install and needs no registration.
const fs = require('node:fs');
const path = require('node:path');
const entry = path.join(__dirname, '../dist/installations.js');
if (fs.existsSync(entry)) {
  const { installations, registerInstallation } = require(entry);
  (async () => {
    // Read the registrations before this install adds itself: a first install creates the shortcuts (ADR-0017).
    const registeredBeforeInstall = await installations().catch(() => []);
    try { await registerInstallation(); }
    catch (error) {
      process.stderr.write(`VansPod 安裝紀錄無法保存：${error.message}\n`);
      process.exitCode = 1;
      return;
    }
    // A shortcut that fails must not fail the install: the student can still run vanspod.
    try { await require('../dist/shortcuts.js').installShortcuts(registeredBeforeInstall); }
    catch (error) {
      const reason = String(error && error.message || error).split(/\r?\n/)[0];
      process.stderr.write(`VansPod 捷徑無法建立，請在終端機執行 vanspod 開啟：${reason}\n`);
    }
  })();
}
