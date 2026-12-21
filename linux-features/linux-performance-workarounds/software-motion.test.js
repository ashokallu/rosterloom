"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { execFileSync } = require("node:child_process");
const { enabledLinuxFeatureInstallPlan } = require("../../scripts/lib/linux-features.js");

test("software motion hook ships with the feature and targets only unaccelerated SVGA on X11", t => {
  const plan = enabledLinuxFeatureInstallPlan({ enabledFeatureIds: ["linux-performance-workarounds"] });
  assert.ok(plan.runtimeHooks.some(h => h.target.endsWith("/linux-performance-workarounds-software-motion.sh")));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "motion-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "glxinfo"), '#!/bin/sh\nprintf "%s\\n" "$INFO"\nexit "$STATUS"\n', { mode: 0o700 });
  const run = (args, env = {}) => execFileSync("/bin/sh", [path.join(__dirname, "software-motion.sh"), ...args],
    { encoding: "utf8", env: { PATH: dir + ":/usr/bin:/bin", DISPLAY: ":1", XDG_SESSION_TYPE: "wayland",
      INFO: "   Accelerated: no\nOpenGL renderer string: SVGA3D; build: RELEASE; LLVM;", STATUS: "0", ...env } });
  const x = "--ozone-platform=x11";
  assert.equal(run([x]), "electron-arg --force-prefers-reduced-motion\n");
  for (const args of [[], ["--ozone-platform=wayland"], [x, "--use-gl=desktop"], [x, "--force-prefers-reduced-motion"]])
    assert.equal(run(args), "");
  for (const env of [{ DISPLAY: "" }, { STATUS: "1" }, { ROSTERLOOM_SOFTWARE_MOTION: "off" },
    { INFO: "Accelerated: yes\nOpenGL renderer string: SVGA3D" },
    { INFO: "Accelerated: no\nOpenGL renderer string: Other" }]) assert.equal(run([x], env), "");
});
