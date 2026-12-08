import assert from "node:assert/strict";
import { test } from "node:test";
import { ownedShortcuts, syncShortcuts, type ShortcutLink, type ShortcutStore } from "../shortcuts";

const DESKTOP = "C:\\Users\\student\\Desktop\\VansPod.lnk";
const START_MENU = "C:\\Users\\student\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\VansPod.lnk";
const FILES = [DESKTOP, START_MENU];

function npmInstall(prefix: string, node = "C:\\Program Files\\nodejs\\node.exe") {
  return { kind: "npm" as const, root: `${prefix}\\node_modules\\vanspod`, prefix, node, npmCli: `${prefix}\\npm-cli.js` };
}

function fakeStore(initial: Record<string, ShortcutLink> = {}) {
  const links = new Map(Object.entries(initial));
  const store: ShortcutStore = {
    read: async file => links.get(file),
    write: async (file, link) => { links.set(file, link); },
  };
  return { store, links };
}

/** A registration whose shortcuts were already created once. */
function offered<T>(installation: T) { return { ...installation, shortcutsOffered: true }; }

const APPDATA_NPM = "C:\\Users\\student\\AppData\\Roaming\\npm";

test("a first npm install creates the VansPod shortcut on the desktop and in the Start menu", async () => {
  const installation = npmInstall(APPDATA_NPM);
  const { store, links } = fakeStore();
  await syncShortcuts(installation, { registered: [], files: FILES, store });
  const expected = {
    target: "C:\\Program Files\\nodejs\\node.exe",
    arguments: `"${APPDATA_NPM}\\node_modules\\vanspod\\bin\\vanspod.cjs" start`,
    icon: `${APPDATA_NPM}\\node_modules\\vanspod\\media\\brand-icon.ico`,
    minimized: true,
  };
  assert.deepEqual(links.get(DESKTOP), expected);
  assert.deepEqual(links.get(START_MENU), expected);
});

test("an update does not bring back a shortcut that the student deleted", async () => {
  const installation = npmInstall(APPDATA_NPM);
  const { store, links } = fakeStore();
  await syncShortcuts(installation, { registered: [offered(installation)], files: FILES, store });
  assert.equal(links.size, 0);
});

test("an install does not overwrite a VansPod.lnk that the student made for the exe", async () => {
  const installation = npmInstall(APPDATA_NPM);
  const exeLink = { target: "D:\\class\\VansPod.exe", arguments: "", icon: "D:\\class\\VansPod.exe", minimized: false };
  const { store, links } = fakeStore({ [DESKTOP]: exeLink });
  await syncShortcuts(installation, { registered: [], files: FILES, store });
  assert.deepEqual(links.get(DESKTOP), exeLink);
  assert.equal(links.get(START_MENU)?.target, "C:\\Program Files\\nodejs\\node.exe");
});

test("an update points the existing shortcut at the new node, and a second npm location takes it over", async () => {
  const old = npmInstall(APPDATA_NPM, "C:\\nvm\\v24.1.0\\node.exe");
  const { store, links } = fakeStore();
  await syncShortcuts(old, { registered: [], files: [DESKTOP], store });

  const updated = npmInstall(APPDATA_NPM, "C:\\nvm\\v24.2.0\\node.exe");
  await syncShortcuts(updated, { registered: [offered(old)], files: [DESKTOP], store });
  assert.equal(links.get(DESKTOP)?.target, "C:\\nvm\\v24.2.0\\node.exe");

  const other = npmInstall("D:\\tools\\npm");
  await syncShortcuts(other, { registered: [offered(updated)], files: [DESKTOP], store });
  assert.equal(links.get(DESKTOP)?.arguments, `"D:\\tools\\npm\\node_modules\\vanspod\\bin\\vanspod.cjs" start`);
});

test("an install from before ADR-0017 gets the shortcuts once, on its next update", async () => {
  const installation = npmInstall(APPDATA_NPM);
  const { store, links } = fakeStore();
  await syncShortcuts(installation, { registered: [installation], files: FILES, store });
  assert.equal(links.size, 2);
});

test("full removal lists only the shortcuts that start a registered npm installation", async () => {
  const installation = npmInstall(APPDATA_NPM);
  const { store } = fakeStore();
  await syncShortcuts(installation, { registered: [], files: [START_MENU], store });
  await store.write(DESKTOP, { target: "D:/class/VansPod.exe", arguments: "", icon: "", minimized: false });
  const exe = { kind: "exe" as const, file: "D:/class/VansPod.exe", sha256: "0".repeat(64) };
  assert.deepEqual(await ownedShortcuts([exe, installation], FILES, store), [START_MENU]);
  assert.deepEqual(await ownedShortcuts([exe], FILES, store), []);
});
