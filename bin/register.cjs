// Register a packaged install without starting the classroom service. A source
// checkout has not been compiled during npm install and needs no registration.
const fs = require('node:fs');
const path = require('node:path');
const entry = path.join(__dirname, '../dist/installations.js');
if (fs.existsSync(entry)) {
  const { installations, registerInstallation } = require(entry);
  (async () => {
    // Read the registrations before this install adds itself: a first install creates the shortcuts (ADR-0017).
    const before = await installations().catch(() => []);
    try { await registerInstallation(); }
    catch (error) {
      process.stderr.write(`VansPod 安裝紀錄無法保存：${error.message}\n`);
      process.exitCode = 1;
      return;
    }
    // A shortcut that fails must not fail the install: the student can still run vanspod.
    await require('../dist/shortcuts.js').installShortcuts(before).catch(error => {
      process.stderr.write(`VansPod 捷徑無法建立，請在終端機執行 vanspod 開啟：${error.message}\n`);
    });
  })();
}
