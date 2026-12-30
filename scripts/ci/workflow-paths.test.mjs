import "../lib/scratch-git.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { jobs, readYaml, workflows } from "./workflows.mjs";

const platforms = ["macos", "linux", "windows"];
const { ci, release } = workflows;
const path = (file) => new URL("../../" + file, import.meta.url);
const normalize = (needs) => [needs ?? []].flat();

test("all workflow dependencies, local calls and pinned external actions resolve", () => {
  for (const [name, { jobs }] of Object.entries(workflows)) {
    const text = readFileSync(path(".github/workflows/" + name + ".yml"), "utf8");
    if (name === "agent-check") {
      assert.doesNotMatch(text, /^\s*#|\b(?:packages|apps\/(?:browser|iphone|cli)|\.agents\/skills)\//im, name);
    } else {
      assert.doesNotMatch(text.replaceAll("--exclude 'gpui*'", ""), /^\s*#|\b(?:packages|apps\/(?:browser|iphone|cli)|\.agents\/skills|crates\/ardia-[\w-]+)\/|\bgpui\b/im, name);
    }
    for (const [id, job] of Object.entries(jobs)) {
      for (const need of normalize(job.needs)) assert.ok(jobs[need] && need !== id, name + "/" + id);
      for (const { uses } of [job, ...(job.steps ?? [])]) {
        if (!uses) continue;
        if (uses.startsWith("./.github/")) assert.ok(existsSync(path(uses.endsWith(".yml") ? uses : uses + "/action.yml")), uses);
        if (!uses.startsWith("./")) assert.match(uses, /@[a-f0-9]{40}$/);
      }
    }
  }
});

test("every desktop and mobile caller grants the permissions of every called job", () => {
  const levels = ["none", "read", "write"];
  for (const { name, id, job } of jobs) {
    if (!job.uses?.startsWith("./.github/workflows/")) continue;
    const called = workflows[job.uses.split("/").at(-1).replace(/\.yml$/, "")];
    const granted = job.permissions ?? workflows[name].permissions;
    for (const [target, child] of Object.entries(called.jobs)) {
      for (const [scope, needed] of Object.entries(child.permissions ?? called.permissions)) {
        assert.ok(levels.indexOf(granted[scope] ?? "none") >= levels.indexOf(needed), [name, id, target, scope, needed].join(" "));
      }
    }
  }
});

test("only Rust lanes format, and every lane uses the scoped lint runners", () => {
  const { steps } = readYaml("../actions/checks/action.yml").runs;
  const format = steps.find((step) => step.run === "GPUI_CHECKS_HERE=1 scripts/check.sh fmt");
  assert.equal(format.if, "inputs.rust == 'true'");
  for (const command of ["tools/checks/lint-patterns.sh --test", "node tools/checks/lint-render-reach.mjs"]) {
    assert.equal(steps.find((step) => step.run?.split("\n").includes(command)).if, undefined);
  }
  assert.doesNotMatch(JSON.stringify(steps), /ast-grep scan|cargo fmt --all/);
});

test("shared checks have the history needed to verify Windows engine pins", () => {
  for (const job of [ci.jobs.checks, release.jobs["generalized-tests"]]) {
    const checkout = job.steps.find((step) => step.uses?.startsWith("actions/checkout@")).with;
    assert.equal(checkout["fetch-depth"], 0);
    assert.equal(checkout.filter, undefined, "the filtered root suite checkout could stall (#19220)");
    assert.equal(checkout["sparse-checkout"], undefined);
  }
});

test("CI requires the crash-report fixtures on GitHub Ubuntu after vouch", () => {
  const job = ci.jobs["crash-reports"];
  assert.ok(job);
  assert.equal(job.needs, "gate");
  assert.equal(job.if, "needs.gate.outputs.run == 'true'");
  assert.equal(job["runs-on"], "ubuntu-24.04");
  const file = "scripts/build/linux/crash-report-test.test.mjs";
  const step = job.steps.find((step) => step.run === `node --test ${file}`);
  assert.equal(step.if, undefined);
  assert.equal(step.env.ARDIA_REQUIRE_CRASH_FIXTURES, "1");
  const result = spawnSync(process.execPath, ["--test", "--test-name-pattern=with a made-up app", file], {
    env: { ...step.env, PATH: "" },
    encoding: "utf8",
  });
  assert.equal(result.status, 1);
  assert.match(result.stdout + result.stderr, /loopback-only network namespace/);
});

test("Linux and Windows build versioned release hosts and consume the prepared blocker", () => {
  for (const os of ["linux", "windows"]) {
    const { env, jobs } = workflows["_os-" + os];
    assert.equal(env.VERSION, "${{ inputs.version }}");
    assert.equal(release.jobs[os].with.version, "${{ inputs.version }}");
    const host = jobs.build.steps.find((step) => /linux-build app-lib|cargo build.*-p app-host/.test(step.run));
    assert.ok(host.run.split(/linux-build app-lib|cargo build/)[0].includes('export ARDIA_RELEASE_VERSION="$VERSION"'));
    for (const { steps } of Object.values(jobs)) {
      for (const [index, step] of steps.entries()) {
        if (step.run?.includes("fetch-engine.ps1")) assert.equal(step.env.GH_TOKEN, "${{ github.token }}");
        if (!step.run?.includes("seed.mjs --check") && !step.run?.includes("windows-script.ps1 assemble")) continue;
        const before = steps.slice(0, index);
        assert.ok(before.some((step) => step.id === "ubo" && step.uses === "./.github/actions/ubo"));
        assert.equal(step.env.UBO, "${{ steps.ubo.outputs.ext_dir }}");
        if (os === "windows") assert.ok(step.run.includes("-UboDir $env:UBO"));
        else assert.ok(before.some((step) => step.uses === "./.github/actions/ubo-seed"));
      }
    }
  }
  assert.ok(workflows["_os-linux"].jobs.package.steps.some((step) => step.run?.includes('seed.mjs --check --blocker "$UBO"')));
});

test("mobile and Arch jobs reference checked-in release inputs", () => {
  const ios = workflows._mobile.jobs.ios.steps.find((step) => step.uses === "./.github/actions/rust-env");
  assert.equal(ios.with.target, "aarch64-apple-ios-sim");
  const android = "apps/android/scripts/androidRelease.ts";
  assert.ok(existsSync(path(android)) && JSON.stringify(workflows["release-mobile"]).includes(android));
  const arch = release.jobs.publish.steps.find((step) => step.run?.includes("/linux/arch/build-package.sh"));
  const key = "scripts/linux/linux-update.pem";
  assert.ok(existsSync(path(key)) && arch.run.includes('$PWD/' + key + ':/' + key + ':ro'));
});

test("one path classifier controls all CI lanes", () => {
  assert.deepEqual(Object.keys(ci.on), ["pull_request", "push"]);
  assert.deepEqual(ci.on.push.branches, ["main"]);
  assert.equal(ci.jobs.gate.steps.filter((step) => step.id === "plan").length, 1);
  for (const lane of [...platforms, "mobile", "web", "cli"]) {
    assert.ok(ci.jobs[lane].if.includes("needs.gate.outputs." + lane + " == 'true'"));
    assert.ok(ci.jobs.gate.outputs[lane].includes("steps.plan.outputs." + lane));
  }
  assert.deepEqual(ci.jobs.web.strategy.matrix.app, ["site", "docs", "dashboard", "bot", "vault"]);
});

for (const os of platforms) {
  test(os + " uses the same build and test graph in CI and release", () => {
    const file = "_os-" + os;
    const { jobs, on } = workflows[file];
    assert.deepEqual(Object.keys(on), ["workflow_call"]);
    for (const [caller, mode] of [[ci, "ci"], [release, "release"]]) {
      assert.equal(caller.jobs[os].uses, "./.github/workflows/" + file + ".yml");
      assert.equal(caller.jobs[os].with.mode, mode);
    }
    assert.equal(release.jobs[os].needs, "generalized-tests");
    if (os === "macos") {
      assert.equal(jobs.sign.needs, "build");
      const pack = jobs.build.steps.find((step) => step.name === "Unsigned application");
      assert.ok(pack.run.includes('COPYFILE_DISABLE=1 tar --no-mac-metadata -cf "$RUNNER_TEMP/archive.tar" -C "$DIST" Ardia.xcarchive provenance.txt'));
      const unpackIndex = jobs.sign.steps.findIndex((step) => step.run?.includes("scripts/release/unpack-build.py"));
      const setupIndex = jobs.sign.steps.findIndex((step) => step.run?.includes("scripts/release/signing.sh setup"));
      assert.ok(unpackIndex >= 0 && setupIndex > unpackIndex);
      assert.doesNotMatch(JSON.stringify(jobs.sign.steps[unpackIndex]), /secrets\./);
    } else {
      assert.equal(jobs.package.needs, "build");
      assert.doesNotMatch(JSON.stringify(jobs.package), /secrets\./);
      assert.equal(jobs.sign.needs, "package");
      assert.doesNotMatch(JSON.stringify(jobs.sign), /ubo-seed|fetch-engine/);
    }
    assert.match(jobs.sign.if, /inputs.mode == 'release' && github.event_name == 'workflow_dispatch' && github.ref == 'refs\/heads\/main'/);
    assert.deepEqual(jobs.test.needs, ["build", "sign"]);
    assert.ok(jobs.test.if.includes("inputs.mode == 'ci' || needs.sign.result == 'success'"));
    assert.doesNotMatch(JSON.stringify(jobs.build), /secrets\./);
    for (const cpu of ["x64", "arm64"]) assert.ok(jobs.build.strategy.matrix.cpu.includes(cpu));
  });
}

test("release gates only permit an explicit performance skip after all platform tests succeed", () => {
  assert.deepEqual(Object.keys(release.on), ["workflow_dispatch"]);
  const { inputs } = release.on.workflow_dispatch;
  assert.equal(inputs.dry_run.default, true);
  assert.equal(inputs.skip_perf.default, false);
  const { publish, "perf-gate": perf } = release.jobs;
  assert.deepEqual(perf.needs, platforms);
  assert.deepEqual(publish.needs, ["generalized-tests", ...platforms, "perf-gate"]);
  assert.equal(inputs.from_run.default, "");
  assert.ok(publish.if.includes("needs.generalized-tests.result == 'success'"));
  assert.ok(publish.if.includes("inputs.from_run != '' && !inputs.dry_run && needs.generalized-tests.outputs.tag_sha != ''"));
  for (const os of platforms) assert.ok(publish.if.includes("needs." + os + ".result == 'success'"));
  assert.match(publish.if, /needs.perf-gate.result == 'success' \|\| \(inputs.skip_perf && needs.perf-gate.result == 'skipped'\)/);
  for (const step of publish.steps.filter((step) => step.run?.includes("git push origin"))) assert.match(step.if, /!inputs.dry_run/);
  const assets = publish.steps.filter((step) => step.uses?.startsWith("actions/download-artifact@")).map((step) => step.with.name);
  assert.deepEqual(assets.sort(), ["linux-arm64", "linux-x64", "macos-arm64", "macos-x64", "windows"]);
});

test("a single workspace lock determines the Cargo cache on each runner", () => {
  const setup = jobs.flatMap(({ job }) => job.steps ?? []).filter((step) => step.uses === "./.github/actions/rust-env");
  assert.ok(setup.length >= 7);
  for (const { with: inputs } of setup) {
    assert.equal(inputs.lock_hash, "${{ hashFiles('Cargo.lock') }}");
    assert.ok(inputs.cache_prefix.startsWith("workspace-${{ runner.os }}-${{ runner.arch }}"));
    assert.doesNotMatch(inputs.components ?? "", /,/);
  }
  const check = readYaml("../actions/checks/action.yml");
  const rust = check.runs.steps.find((step) => step.run?.includes("cargo test"));
  assert.match(rust.run, /--workspace/);
  assert.equal(rust.env.ARDIA_REQUIRE_IMPORT_CROSSCHECK, "rust");
});

test("desktop CI lints first-party crates without vendored GPUI and runs the full workspace test suite", () => {
  const clippyScope = "--locked --workspace --exclude 'gpui*'";
  for (const [name, steps] of [
    ["linux", readYaml("../actions/checks/action.yml").runs.steps],
    ["macos", workflows["_os-macos"].jobs.build.steps],
    ["windows", workflows["_os-windows"].jobs.build.steps],
  ]) {
    const commands = steps.flatMap((step) => step.run?.split("\n") ?? []);
    assert.ok(commands.includes(`cargo clippy ${clippyScope} --no-deps --all-targets -- -D warnings`), name);
    if (name === "macos") {
      assert.ok(commands.includes("cargo test --locked -p gpui_platform --no-run"), name);
      assert.ok(commands.some((command) => command.endsWith("cargo test --locked --workspace --exclude gpui_platform")), name);
      const macTest = workflows["_os-macos"].jobs.test;
      assert.equal(macTest["runs-on"], "macos-26");
      const keyboard = macTest.steps.find((step) => step.name === "AppKit keyboard and activation regressions");
      assert.equal(keyboard.env.ARDIA_REQUIRE_KEYBOARD, "1");
    } else if (name === "linux") {
      assert.ok(commands.some((command) => command.endsWith("cargo test --locked --workspace --exclude ui")), name);
      assert.ok(commands.some((command) => command.endsWith("cargo test --locked -p ui --lib --test integration --test scale")), name);
      assert.ok(commands.some((command) => command.includes("FONTCONFIG_FILE=") && command.endsWith("cargo test --locked -p ui --test shots")), name);
    } else {
      assert.ok(commands.some((command) => command.endsWith("cargo test --locked --workspace")), name);
    }
  }
});

test("Blacksmith compiles both AppKit tests and the unlocked Mac runs those binaries", () => {
  const { build, test } = workflows["_os-macos"].jobs;
  assert.equal(build["runs-on"], "blacksmith-12vcpu-macos-27");
  const native = build.steps.find((step) => step.name === "Native tests");
  const upload = build.steps.find((step) => step.with?.name === "appkit-tests");
  const download = test.steps.find((step) => step.with?.name === "appkit-tests");
  assert.match(native.run, /scripts\/ci\/desktop.sh keyboard-build "\$RUNNER_TEMP\/appkit-tests"/);
  assert.ok(build.steps.indexOf(upload) > build.steps.indexOf(native));
  assert.match(upload.uses, /^actions\/upload-artifact@/);
  assert.match(download.uses, /^actions\/download-artifact@/);
  for (const step of [native, upload, download]) assert.equal(step.if, "inputs.mode == 'ci'");
  assert.equal(upload.with["if-no-files-found"], "error");
  assert.equal(upload.with.path, download.with.path);
  assert.equal(download.with["run-id"], undefined);
  const plan = test.steps.findIndex((step) => step.id === "mac-scripts");
  assert.ok(plan >= 0);
  const scripts = test.steps.slice(plan + 1, test.steps.indexOf(download));
  assert.match(scripts[0].uses, /^pnpm\/action-setup@/);
  assert.equal(scripts[1].run, "pnpm install --frozen-lockfile");
  assert.equal(scripts[2].run, "node scripts/ci/select-root-tests.mjs --run-mac");
  for (const step of scripts) assert.equal(step.if, "inputs.mode == 'ci' && steps.mac-scripts.outputs.mac == 'true'");
  const run = test.steps.find((step) => step.run === "scripts/ci/desktop.sh keyboard");
  assert.ok(test.steps.indexOf(run) > test.steps.indexOf(download));
  assert.equal(run.if, "inputs.mode == 'ci'");
  assert.equal(run.env.APPKIT_TEST_DIR, download.with.path);
  assert.equal(run.env.ARDIA_REQUIRE_KEYBOARD, "1");
  assert.doesNotMatch(JSON.stringify(test.steps), /cargo test|rust-env/);
});

test("the AppKit handoff selects Cargo test executables and propagates harness failures", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "appkit tests-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const out = join(dir, "artifact");
  const env = { ...process.env, PATH: dir + ":" + process.env.PATH, APPKIT_TEST_DIR: out, ARDIA_REQUIRE_KEYBOARD: "1" };
  const run = (...args) => spawnSync("bash", ["scripts/ci/desktop.sh", ...args], { encoding: "utf8", env });
  const names = ["question_keeps_keyboard", "appkit_main_thread"];
  const targets = names.map((name) => {
    const executable = join(dir, name + "-hash");
    writeFileSync(executable, '#!/bin/bash\necho "${0##*/}:$ARDIA_REQUIRE_KEYBOARD"\n', { mode: 0o644 });
    return { reason: "compiler-artifact", target: { name, kind: ["test"] }, executable };
  });
  writeFileSync(join(dir, "cargo"), '#!/bin/bash\ncat "$APPKIT_TEST_DIR.json"\n', { mode: 0o755 });
  const stage = (records) => {
    writeFileSync(out + ".json", records.map((record) => JSON.stringify(record)).join("\n"));
    return run("keyboard-build", out);
  };
  assert.notEqual(stage(targets.slice(0, 1)).status, 0);
  assert.notEqual(stage([...targets, { ...targets[0], executable: targets[1].executable }]).status, 0);
  const build = stage([...targets, { reason: "build-finished", success: true }]);
  assert.equal(build.status, 0, build.stderr);
  const result = run("keyboard");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split("\n"), names.map((name) => name + ":1"));
  for (const [index, name] of names.entries()) {
    writeFileSync(join(out, name), "#!/bin/bash\nexit 17\n");
    const failure = run("keyboard");
    assert.equal(failure.status, 17);
    assert.equal(failure.stdout, index === 0 ? "" : names[0] + ":1\n");
    assert.equal(stage(targets).status, 0);
  }
});

test("CLI packaging checks the distributed v3 manifest and shared folder table", (t) => {
  const step = readYaml("../actions/cli/action.yml").runs.steps.find((step) => step.name === "Validate packaged plugin manifest");
  const dir = mkdtempSync(join(tmpdir(), "cli-manifest-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const target = join(dir, "archives/cli/plugin.json");
  mkdirSync(dirname(target), { recursive: true });
  const manifest = JSON.parse(readFileSync(path("plugins/cli/plugin.json"), "utf8"));
  for (const change of [{}, { manifest: 2 }, { id: "other" }, { version: "0.invalid" }]) {
    writeFileSync(target, JSON.stringify({ ...manifest, ...change }));
    const run = spawnSync("bash", ["-ec", step.run], { cwd: path(""), encoding: "utf8", env: { ...process.env, RUNNER_TEMP: dir } });
    assert.equal(run.status === 0, Object.keys(change).length === 0, run.stderr);
  }
  assert.ok(step.run.includes("diff -u crates/app/src/plugins/folders/shared_table.json plugins/cli/ts/assets/config-folders.json"));
});

test("seed generations continue sequentially and a resume cannot wipe its own tree", () => {
  const { jobs } = workflows["engine-seed"];
  for (const [kind, count] of [["tree", 3], ["mac", 4]]) {
    for (let n = 1; n <= count; n++) {
      const job = jobs[kind + "-" + n];
      assert.ok(normalize(job.needs).includes("plan"));
      if (n > 1) assert.ok(job.needs.includes(kind + "-" + (n - 1)));
      assert.equal(job.steps.at(-1).uses, "./.github/actions/engine-seed-" + kind);
    }
  }
  const wipe = readYaml("../actions/engine-seed-tree/action.yml").runs.steps.find((step) => step.run?.includes("sudo find"));
  assert.equal(wipe.if, "inputs.fresh == 'true' && inputs.first == 'true'");
});

test("CLI packaging validates three platforms and never publishes a dry run", () => {
  const cli = workflows["release-plugins"];
  assert.deepEqual(cli.on.push.tags, ["cli-v*"]);
  assert.equal(cli.on.workflow_dispatch.inputs.dry_run.default, true);
  assert.deepEqual(
    [cli.jobs["build-macos"]["runs-on"], ...cli.jobs.build.strategy.matrix.include.map(({ runner }) => runner)],
    ci.jobs.cli.strategy.matrix.runner,
  );
  assert.equal(cli.jobs["sign-macos"]["runs-on"], "macos-26");
  assert.equal(cli.jobs["package-macos"]["runs-on"], "macos-26");
  assert.deepEqual(cli.jobs.publish.needs, ["validate", "build", "package-macos"]);
  assert.match(cli.jobs.publish.steps.at(-1).if, /!inputs.dry_run/);
  assert.equal(workflows.maintenance.jobs["update-cua-driver"].if, "github.event.schedule == '0 13 * * *'");
});

test("release ubo-seed publishes a directory only after a successful nonempty engine fetch", (t) => {
  const job = workflows["_os-linux"].jobs.package;
  const step = job.steps.find((s) => s.id === "engine");
  const dir = mkdtempSync(join(tmpdir(), "ubo-fetch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fetch = join(dir, "engine/scripts/fetch-engine.sh");
  mkdirSync(dirname(fetch), { recursive: true });
  writeFileSync(fetch, '#!/bin/bash\n[[ "$*" == "--arch linux-x86_64" ]] || exit 2\necho "$RESULT"\nexit "$STATUS"\n', { mode: 0o755 });
  const output = join(dir, "output");
  for (const [status, result] of [[42, "/partial"], [0, ""], [0, "/engine path"]]) {
    writeFileSync(output, "");
    const run = spawnSync("bash", ["-ec", step.run], {
      cwd: dir, encoding: "utf8", env: { ...process.env, ENGINE_ARCH: "linux-x86_64", GITHUB_OUTPUT: output, STATUS: String(status), RESULT: result },
    });
    const ok = status === 0 && result !== "";
    assert.equal(run.status === 0, ok, `fetch returned ${status} and '${result}': ${run.stderr}`);
    assert.equal(readFileSync(output, "utf8"), ok ? `dir=${result}\n` : "");
  }
});

test("release packaging checks out all engine inputs", () => {
  for (const job of [workflows["_os-linux"].jobs.package, workflows["_os-macos"].jobs.sign, workflows["_os-windows"].jobs.package]) {
    const checkout = job.steps.find((step) => step.uses?.startsWith("actions/checkout@"));
    assert.ok(checkout);
    assert.equal(checkout.with?.["sparse-checkout"], undefined);
  }
});

test("Windows verifies signatures in CI and checks the release installer hash before all seven shards", () => {
  const { build, test, signpath } = workflows["_os-windows"].jobs;
  for (const job of [build, signpath]) assert.ok(job.steps.some((step) => step.run === "scripts/build/windows/verify-authenticode.test.ps1"));
  assert.deepEqual(JSON.parse(test.strategy.matrix.shard.match(/'([^']*?,[^']*)'/)[1]), ["1,6,7", "2", "5", "3,4"]);
  assert.equal(test.env.CHECK_SHARD, "${{ matrix.shard }}");
  const run = test.steps.map((step) => step.run).join("\n");
  assert.match(run, /Get-FileHash .* -Algorithm SHA256[\s\S]*-cne .*throw[\s\S]*installer-check\.ps1 .* -Shard \(\$env:CHECK_SHARD -split ","\)/);
});

test("old and new agent clients dispatch the same command and find its run by commit and nonce", () => {
  const agent = workflows["agent-check"];
  const inputs = agent.on.workflow_dispatch.inputs;
  assert.deepEqual(Object.keys(inputs), ["sha", "nonce", "command", "artifact", "runner", "downloads"]);
  assert.deepEqual(Object.keys(inputs).filter((name) => inputs[name].required), ["sha", "nonce", "command"]);
  assert.equal(agent["run-name"], "agent-check ${{ inputs.sha }} ${{ inputs.nonce }}: ${{ inputs.command }}");
  assert.equal(agent.jobs.run.name, "Command");
  assert.equal(agent.jobs.cleanup.needs, "run");
  assert.equal(agent.jobs.cleanup.if, "always()");
});
