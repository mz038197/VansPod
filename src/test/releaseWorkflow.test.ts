import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { parse } from "yaml";

type Step = { name?: string; run?: string; uses?: string; with?: Record<string, string> };
type Workflow = { on: { push?: { tags?: string[]; branches?: string[] }; pull_request?: unknown }; jobs: Record<string, { steps: Step[] }> };

const WORKFLOW = path.join(__dirname, "..", "..", ".github", "workflows", "release.yml");
const HOST_SETUP = "vanspod-host-setup.cmd";
// "abc" 的 SHA-256（FIPS 180-2 範例）。
const ABC_SHA256 = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

function releaseSteps(): Step[] {
  const workflow = parse(fs.readFileSync(WORKFLOW, "utf8")) as Workflow;
  return workflow.jobs.release.steps;
}

function step(steps: Step[], name: string): Step {
  const found = steps.find((item) => item.name === name);
  assert.ok(found, `release.yml has no step "${name}"`);
  return found;
}

describe("Windows release workflow", () => {
  it("publishes only for a v* tag push, not for a normal push", () => {
    const workflow = parse(fs.readFileSync(WORKFLOW, "utf8")) as Workflow;
    assert.deepEqual(Object.keys(workflow.on), ["push"]);
    assert.deepEqual(workflow.on.push, { tags: ["v*"] });
  });

  it("runs npm test, which includes the Host Setup Seam B tests, before the Release is created", () => {
    const steps = releaseSteps();
    const testIndex = steps.findIndex((item) => item.run?.trim() === "npm test");
    const publishIndex = steps.indexOf(step(steps, "Publish GitHub Release"));
    assert.ok(testIndex >= 0, "release.yml runs npm test");
    assert.ok(testIndex < publishIndex, "npm test runs before the Release step");
    assert.ok(fs.existsSync(path.join(__dirname, "hostSetup.test.js")), "the Seam B tests compile into dist/test");
  });

  it("lists the Host Setup .cmd in SHA256SUMS.txt with its SHA-256", () => {
    const steps = releaseSteps();
    const checksum = step(steps, "Create checksum").run;
    assert.ok(checksum);
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "vanspod-release-"));
    try {
      fs.mkdirSync(path.join(folder, "dist"));
      fs.writeFileSync(path.join(folder, "dist", "VansPod.exe"), "exe");
      fs.writeFileSync(path.join(folder, "dist", "VansPod.exe.br"), "br");
      fs.writeFileSync(path.join(folder, "dist", HOST_SETUP), "abc");
      execSync(checksum.trim(), { cwd: folder, stdio: "pipe" });
      const sums = fs.readFileSync(path.join(folder, "dist", "SHA256SUMS.txt"), "utf8");
      assert.ok(sums.split("\n").includes(`${ABC_SHA256}  ${HOST_SETUP}`), sums);
      assert.match(sums, /^[a-f0-9]{64} {2}VansPod\.exe$/m);
      assert.match(sums, /^[a-f0-9]{64} {2}VansPod\.exe\.br$/m);
    } finally {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });

  it("copies the Host Setup .cmd from installer/ into dist/ before the checksum is made", () => {
    const steps = releaseSteps();
    const copyIndex = steps.findIndex((item) => item.run?.includes(`installer/${HOST_SETUP}`) && item.run.includes("dist/"));
    assert.ok(copyIndex >= 0, "a step copies the .cmd into dist/");
    assert.ok(copyIndex < steps.indexOf(step(steps, "Create checksum")));
  });

  it("attaches the Host Setup .cmd to the GitHub Release and to the build artifact", () => {
    const steps = releaseSteps();
    const publish = step(steps, "Publish GitHub Release").run ?? "";
    const createLine = publish.split("\n").find((line) => line.includes("gh release create"));
    const uploadLine = publish.split("\n").find((line) => line.includes("gh release upload"));
    for (const line of [createLine, uploadLine]) {
      assert.ok(line?.includes(`dist/${HOST_SETUP}`), `Release command lists the .cmd: ${line}`);
      assert.ok(line?.includes("dist/SHA256SUMS.txt"));
    }
    assert.ok(step(steps, "Save release artifacts").with?.path.includes(`dist/${HOST_SETUP}`));
  });
});
