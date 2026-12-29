import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { jobsProveLanes, LANE_JOBS, LANES, outputs, pickLanes, provenMergedPr, readPush, readSchedule } from './ci-lanes.mjs';

const pr = (paths, extra = {}) => ({
  event: 'pull_request',
  files: paths.map(path => (typeof path === 'string' ? { status: 'modified', filename: path } : path)),
  ...extra,
});
// The Windows installer jobs run on their own paths, in weekly runs and when files are unknown,
// not in every full push, and macOS runs only for its own paths and the weekly run.
const WINDOWS_E2E = ['installer', 'switch'];
const lanesFor = ({ macos = false, windows = false } = {}) =>
  Object.keys(LANES).filter(lane => (lane === 'mac-native' ? macos : WINDOWS_E2E.includes(lane) ? windows : true));
const everyLane = lanesFor();

const push = (paths, extra = {}) => ({
  event: 'push',
  baselineGreen: true,
  files: paths.map(path => (typeof path === 'string' ? { status: 'modified', filename: path } : path)),
  ...extra,
});
const allLanes = lanesFor({ macos: true, windows: true });
const withoutMacos = lanesFor();

test('a push to main runs every lane in full', () => {
  assert.deepEqual(pickLanes({ event: 'push' }), { lanes: allLanes, full: true, macos: true, vitest: 'all' });
});

test('a weekly or manual run runs every lane in full, with macOS', () => {
  const full = { lanes: allLanes, full: true, macos: true, vitest: 'all' };
  assert.deepEqual(pickLanes({ event: 'schedule' }), full);
  assert.deepEqual(pickLanes({ event: 'workflow_dispatch' }), full);
});

test('a push whose files are unknown runs every lane in full, with macOS', () => {
  const full = { lanes: allLanes, full: true, macos: true, vitest: 'all' };
  assert.deepEqual(pickLanes({ event: 'push', files: null }), full);
  assert.deepEqual(pickLanes(push([])), full);
});

test('a push that changes code any heavy lane reads runs every lane in full, but only starts macOS for macOS paths', () => {
  const full = { lanes: withoutMacos, full: true, macos: false, vitest: 'all' };
  for (const path of ['backend/a.go', 'frontend/src/renderer/a.ts', 'packages/shared/a.ts', 'test/cli/Dockerfile', 'pricing/a.json', 'package.json']) {
    assert.deepEqual(pickLanes(push([path])), full, path);
  }
  assert.deepEqual(pickLanes(push(['README.md', 'backend/a.go'])), full);
  assert.deepEqual(pickLanes(push([{ status: 'renamed', filename: 'docs/a.go', previous_filename: 'backend/a.go' }])), full);
  for (const path of ['frontend/native/a.swift', 'frontend/assets/dmg/background.png', 'frontend/scripts/build-mac-dmg.mjs']) {
    assert.deepEqual(pickLanes(push([path])), { lanes: lanesFor({ macos: true }), full: true, macos: true, vitest: 'all' }, path);
  }
});

test('a push that changes a workflow or the lane rules runs every lane in full, but not macOS or the installer jobs', () => {
  const full = { lanes: withoutMacos, full: true, macos: false, vitest: 'all' };
  assert.deepEqual(pickLanes(push(['.github/workflows/go.yml'])), full);
  assert.deepEqual(pickLanes(push(['scripts/ci-lanes.mjs'])), full);
  assert.deepEqual(pickLanes(push(['.github/actions/setup-go-cached/action.yml', 'README.md'])), full);
});

test('a truncated push diff runs every lane in full, with macOS', () => {
  const files = Array.from({ length: 3000 }, (_, i) => `docs/${i}.md`);
  assert.deepEqual(pickLanes(push(files)), { lanes: allLanes, full: true, macos: true, vitest: 'all' });
});

test('a push whose base commit has no green CI run runs every lane in full', () => {
  const none = { lanes: [], full: false, macos: false, vitest: '' };
  assert.deepEqual(pickLanes(push(['README.md'])), none);
  const full = { lanes: withoutMacos, full: true, macos: false, vitest: 'all' };
  assert.deepEqual(pickLanes(push(['README.md'], { baselineGreen: false })), full);
  assert.deepEqual(pickLanes(push(['README.md'], { baselineGreen: undefined })), full);
  assert.deepEqual(pickLanes({ event: 'push', files: [{ status: 'modified', filename: 'README.md' }] }), full);
});

test('a push that changes a path nobody listed as independent runs every lane in full, even if no lane rule matches it', () => {
  const full = { lanes: withoutMacos, full: true, macos: false, vitest: 'all' };
  const unlisted = [
    'translations/a.json',
    'contracts/other.json',
    'contracts/session-start-interface.json',
    'integrations/a.md',
    'desktop-version-floor.json',
    'flake.nix',
    'flake.lock',
    'experiments/a.ts',
    'assets/icon.png',
    'LICENSE',
    'docs/assets/readme/a.png',
    '.github/scripts/go-test-parallel.sh',
  ];
  for (const path of unlisted) {
    assert.deepEqual(pickLanes(push([path])), full, path);
    assert.deepEqual(pickLanes(push(['README.md', path])), full, `README.md + ${path}`);
  }
  for (const path of unlisted) {
    // The same path on a PR runs no lane: the full push is what covers it.
    if (!/^(contracts\/session|\.github\/scripts\/go-test)/.test(path)) assert.deepEqual(pickLanes(pr([path])).lanes, [], `PR ${path}`);
  }
});

test('a push that only changes files no heavy lane reads runs only the lanes it touches, without macOS', () => {
  const none = { lanes: [], full: false, macos: false, vitest: '' };
  assert.deepEqual(pickLanes(push(['README.md', 'docs/ci.md', 'AGENTS.md', 'CONTRIBUTING.md'])), none);
  assert.deepEqual(pickLanes(push(['scripts/daily-ao/update.ps1'])), { ...none, lanes: ['switch', 'config'] });
  assert.deepEqual(pickLanes(push(['scripts/daily-ao/update.ps1'], { provenPr: true })), { ...none, lanes: ['config'] });
  assert.deepEqual(pickLanes(push(['.github/ISSUE_TEMPLATE/config.yml'])), { ...none, lanes: ['config'] });
  assert.deepEqual(pickLanes(push(['packages/mobile/a.ts', 'README.md'])), { ...none, lanes: ['mobile'] });
  assert.deepEqual(pickLanes(push(['scripts/a.mjs', 'packages/mobile/a.ts'])), { ...none, lanes: ['mobile', 'config'] });
});

test('drafts and stacked PRs run no lanes, even with ci:full', () => {
  const none = { lanes: [], full: false, macos: false, vitest: '' };
  assert.deepEqual(pickLanes(pr(['backend/a.go'], { draft: true, labels: ['ci:full'] })), none);
  assert.deepEqual(pickLanes(pr(['backend/a.go'], { base: 'feat/parent' })), none);
});

test('a docs-only PR runs no lanes', () => {
  assert.deepEqual(pickLanes(pr(['README.md', 'docs/ci.md', 'AGENTS.md'])).lanes, []);
});

test('drafts and stacked PRs from forks', () => {
  assert.deepEqual(pickLanes(pr(['backend/a.go'], { draft: true, base: 'feat/parent', fork: true })).lanes, []);
  assert.throws(() => pickLanes(pr(['backend/a.go'], { base: 'feat/parent', fork: true })), /target main and push again/);
  assert.deepEqual(pickLanes(pr(['backend/a.go'], { fork: true })).lanes, ['go', 'cli-e2e']);
});

test('a renderer change runs the frontend lane, with related vitest files and the Electron boundary', () => {
  const pick = pickLanes(pr(['frontend/src/renderer/a.ts', 'frontend/src/renderer/a.test.ts']));
  assert.deepEqual(pick.lanes, ['frontend', 'renderer', 'boundary']);
  assert.equal(pick.vitest, 'src/renderer/a.ts src/renderer/a.test.ts');
  assert.equal(pick.macos, false);
});

test('an httpd change runs Go, CLI E2E and the Electron boundary, and the installer test only for the server wiring', () => {
  assert.deepEqual(pickLanes(pr(['backend/internal/httpd/controllers/session.go'])).lanes, ['go', 'cli-e2e', 'boundary']);
  assert.deepEqual(pickLanes(pr(['backend/internal/httpd/server.go'])).lanes, ['go', 'cli-e2e', 'boundary', 'installer']);
});

test('files backend tests and Go CI read from outside backend/ run the Go lane', () => {
  assert.deepEqual(pickLanes(pr(['contracts/session-start-interface.json'])).lanes, ['go']);
  assert.deepEqual(pickLanes(pr(['go.work'])).lanes, ['go']);
  assert.deepEqual(pickLanes(pr(['.github/scripts/go-test-parallel.sh'])).lanes, ['go', 'config']);
  assert.ok(pickLanes(pr(['frontend/scripts/prepare-cloudflared.mjs'])).lanes.includes('go'));
});

test('packages/shared reaches the frontend and mobile, with all vitest files', () => {
  const pick = pickLanes(pr(['packages/shared/theme/palette.ts']));
  assert.deepEqual(pick.lanes, ['frontend', 'renderer', 'boundary', 'mobile']);
  assert.equal(pick.vitest, 'all');
});

test('a workflow edit runs every lane except native macOS', () => {
  const pick = pickLanes(pr(['.github/workflows/ci.yml']));
  assert.deepEqual(pick.lanes, everyLane);
  assert.equal(pick.vitest, 'all');
  assert.equal(pick.macos, false);
});

test('labels select native coverage', () => {
  assert.deepEqual(pickLanes(pr(['frontend/src/main/a.ts'], { labels: ['ci:macos'] })).lanes, ['frontend', 'renderer', 'boundary', 'mac-native']);
  const full = pickLanes(pr(['README.md'], { labels: ['ci:full'] }));
  assert.deepEqual(full.lanes, Object.keys(LANES));
  assert.equal(full.full, true);
});

test('native helper paths start the macOS jobs without a label', () => {
  const pick = pickLanes(pr(['frontend/native/wake-helper/WakePolicy.swift']));
  assert.deepEqual(pick.lanes, ['mac-native']);
  assert.equal(pick.macos, true);
  assert.ok(pickLanes(pr(['frontend/assets/dmg/background.png'])).lanes.includes('mac-native'));
});

test('a rename counts its old path', () => {
  assert.deepEqual(pickLanes(pr([{ status: 'renamed', filename: 'docs/a.go', previous_filename: 'backend/a.go' }])).lanes, ['go', 'cli-e2e']);
});

test('a truncated file list runs every lane', () => {
  const files = Array.from({ length: 3000 }, (_, i) => `docs/${i}.md`);
  assert.deepEqual(pickLanes(pr(files)).lanes, everyLane);
});

test('vitest runs all files when related selection cannot be trusted', () => {
  assert.equal(pickLanes(pr(['frontend/src/renderer/test/setup.ts'])).vitest, 'all');
  assert.equal(pickLanes(pr(['frontend/package.json'])).vitest, 'all');
  assert.equal(pickLanes(pr(['frontend/src/renderer/my file.ts'])).vitest, 'all');
  assert.equal(pickLanes(pr([{ status: 'removed', filename: 'frontend/src/renderer/a.ts' }])).vitest, 'all');
});

test('outputs are one GitHub output line each', () => {
  const text = outputs(pickLanes(pr(['packages/mobile/a.ts'])));
  assert.equal(text, 'lanes=["mobile"]\nfrontend=false\ninstaller=false\nswitch=false\nfull=false\nwindows_only=false\nmacos=false\nvitest=\n');
});

test('every lane is used by a workflow', () => {
  const workflows = ['ci.yml', 'frontend.yml'].map(name => readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8')).join('\n');
  for (const lane of Object.keys(LANES)) {
    assert.ok(workflows.includes(`'${lane}')`), `no workflow job runs lane ${lane}`);
  }
});

test('every always-run vitest file exists', () => {
  const list = readFileSync(new URL('../frontend/scripts/ci-vitest-always-run.txt', import.meta.url), 'utf8').split('\n').filter(Boolean);
  assert.ok(list.length > 0);
  for (const path of list) {
    assert.doesNotThrow(() => readFileSync(new URL(`../frontend/${path}`, import.meta.url)), `missing ${path}`);
  }
});

// A merged PR's lane jobs, as the jobs API lists them.
const jobs = (...names) => names.map(name => ({ name, conclusion: 'success' }));
const goJobs = jobs('changes', 'go / backend-core (0)', 'go / lint', 'ci-ok');

test('a push that merges a PR with a proven run runs only the Windows jobs', () => {
  const pick = pickLanes(push(['backend/internal/cli/x.go', 'frontend/src/a.ts'], { provenPr: true }));
  assert.deepEqual(pick, { lanes: ['go', 'cli-e2e'], full: false, macos: false, vitest: '', windowsOnly: true });
  assert.match(outputs(pick), /windows_only=true/);
  assert.match(outputs(pick), /full=false/);
});

test('a proven PR push still starts macOS by its own rule', () => {
  const pick = pickLanes(push(['frontend/native/a.swift'], { provenPr: true }));
  assert.deepEqual(pick.lanes, ['mac-native']);
  assert.equal(pick.macos, true);
  assert.equal(pick.windowsOnly, true);
});

test('without a proven PR a push runs everything, as before', () => {
  const pick = pickLanes(push(['backend/internal/cli/x.go'], { provenPr: false }));
  assert.equal(pick.full, true);
  assert.equal(pick.windowsOnly, undefined);
  assert.match(outputs(pick), /windows_only=false/);
});

test('a proven PR push that changes a workflow or the lane rules runs everything', () => {
  for (const path of ['.github/workflows/go.yml', 'scripts/ci-lanes.mjs']) {
    const pick = pickLanes(push([path], { provenPr: true }));
    assert.equal(pick.full, true, path);
    assert.equal(pick.windowsOnly, undefined, path);
  }
});

test('a proven PR push with unknown or truncated files runs everything', () => {
  assert.equal(pickLanes({ event: 'push', provenPr: true, files: null }).full, true);
  assert.equal(pickLanes(push(Array.from({ length: 3000 }, (_, i) => `backend/f${i}.go`), { provenPr: true })).full, true);
});

test('a docs-only proven push keeps the cheaper independent skip', () => {
  const pick = pickLanes(push(['docs/a.md'], { provenPr: true }));
  assert.equal(pick.windowsOnly, undefined);
  assert.equal(pick.full, false);
});

test('a proven PR does not change PR runs', () => {
  assert.equal(pickLanes(pr(['backend/a.go'], { provenPr: true })).windowsOnly, undefined);
});

test('jobs prove a PR run only when the lane jobs of its files succeeded', () => {
  assert.equal(jobsProveLanes(['go', 'cli-e2e'], jobs('go / backend-core (0)', 'cli-e2e / native (ubuntu-latest)')), true);
  assert.equal(jobsProveLanes(['frontend', 'boundary'], jobs('frontend / vitest', 'changes')), true);
  assert.equal(jobsProveLanes(['config'], jobs('ci-ok: Test CI scripts')), true);
});

test('a draft run (green, no lane jobs) proves nothing', () => {
  const draftRun = jobs('changes', 'ci-ok');
  assert.equal(jobsProveLanes(['go', 'cli-e2e'], draftRun), false);
  assert.equal(jobsProveLanes([], draftRun), false);
  assert.equal(jobsProveLanes(['go'], [...draftRun, { name: 'go', conclusion: 'skipped' }]), false);
});

test('a failed, cancelled or missing lane job proves nothing', () => {
  assert.equal(jobsProveLanes(['go'], [...goJobs, { name: 'go / lint', conclusion: 'failure' }]), false);
  assert.equal(jobsProveLanes(['go', 'cli-e2e'], goJobs), false);
  assert.equal(jobsProveLanes(['go'], null), false);
});

// A fake gh: each route answers by a substring of the path.
const fakeGh = (routes) => (...args) => {
  const path = args.find(arg => arg.startsWith('repos/'));
  for (const [needle, answer] of Object.entries(routes)) {
    if (path.includes(needle)) {
      if (answer instanceof Error) throw answer;
      return typeof answer === 'string' ? answer : JSON.stringify(answer);
    }
  }
  throw new Error(`unexpected ${path}`);
};
const SHA = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const BEFORE = 'c'.repeat(40);
const goFile = ['backend/internal/cli/x.go'];
const mergedPr = { merged_at: 't', merge_commit_sha: SHA, base: { ref: 'main' }, head: { sha: HEAD } };
const prRoutes = (extra = {}) => ({
  [`compare/${BEFORE}`]: '1\n',
  [`commits/${SHA}/pulls`]: [mergedPr],
  [`head_sha=${HEAD}`]: { workflow_runs: [{ id: 7, conclusion: 'success' }] },
  'runs/7/jobs': 'go / backend-core (0)\tsuccess\ncli-e2e / native (ubuntu-latest)\tsuccess\nci-ok\tsuccess\n',
  ...extra,
});
const files = goFile.map(filename => ({ status: 'modified', filename }));

test('provenMergedPr accepts a merged PR whose real run passed', () => {
  assert.equal(provenMergedPr('o/r', BEFORE, SHA, files, fakeGh(prRoutes())), true);
});

test('provenMergedPr rejects a draft run that ended green', () => {
  const api = fakeGh(prRoutes({ 'runs/7/jobs': 'changes\tsuccess\nci-ok\tsuccess\n' }));
  assert.equal(provenMergedPr('o/r', BEFORE, SHA, files, api), false);
});

test('provenMergedPr rejects no PR, an unmerged PR, several commits and a failed run', () => {
  assert.equal(provenMergedPr('o/r', BEFORE, SHA, files, fakeGh(prRoutes({ [`commits/${SHA}/pulls`]: [] }))), false);
  assert.equal(provenMergedPr('o/r', BEFORE, SHA, files, fakeGh(prRoutes({ [`commits/${SHA}/pulls`]: [{ ...mergedPr, merge_commit_sha: HEAD }] }))), false);
  assert.equal(provenMergedPr('o/r', BEFORE, SHA, files, fakeGh(prRoutes({ [`compare/${BEFORE}`]: '2\n' }))), false);
  assert.equal(provenMergedPr('o/r', BEFORE, SHA, files, fakeGh(prRoutes({ [`head_sha=${HEAD}`]: { workflow_runs: [{ id: 7, conclusion: 'failure' }] } }))), false);
});

test('provenMergedPr treats any lookup error as unproven', () => {
  for (const route of [`compare/${BEFORE}`, `commits/${SHA}/pulls`, `head_sha=${HEAD}`, 'runs/7/jobs']) {
    assert.equal(provenMergedPr('o/r', BEFORE, SHA, files, fakeGh(prRoutes({ [route]: new Error('HTTP 502') }))), false, route);
  }
});

test('readPush runs everything when the PR lookup fails', () => {
  const compare = `ahead\nmodified\t${goFile[0]}\t\n`;
  const { [`compare/${BEFORE}`]: _total, ...rest } = prRoutes({ [`commits/${SHA}/pulls`]: new Error('HTTP 502') });
  const routes = { ...rest, [`compare/${BEFORE}...${SHA}`]: compare, 'event=push': 'success\n' };
  // The compare route answers both calls: total_commits is read from a --jq call.
  const api = (...args) => (args.includes('.total_commits') ? '1\n' : fakeGh(routes)(...args));
  const push2 = readPush('o/r', BEFORE, SHA, api);
  assert.equal(push2.provenPr, false);
  assert.equal(pickLanes({ event: 'push', ...push2 }).windowsOnly, undefined);
  const proven = readPush('o/r', BEFORE, SHA, (...args) => (args.includes('.total_commits') ? '1\n' : fakeGh({ ...routes, [`commits/${SHA}/pulls`]: [mergedPr] })(...args)));
  assert.equal(proven.provenPr, true);
  assert.equal(pickLanes({ event: 'push', ...proven }).windowsOnly, true);
});

test('the weekly run is skipped only when main has not moved since the last green weekly run', () => {
  const same = readSchedule('o/r', SHA, () => `${SHA}\n`);
  assert.deepEqual(same, { scheduleSkip: true });
  assert.deepEqual(pickLanes({ event: 'schedule', ...same }), { lanes: [], full: false, macos: false, vitest: '' });
  for (const answer of [`${HEAD}\n`, '\n']) {
    const moved = readSchedule('o/r', SHA, () => answer);
    assert.equal(moved.scheduleSkip, false);
    assert.equal(pickLanes({ event: 'schedule', ...moved }).full, true);
  }
});

test('a failed weekly lookup runs the weekly run', () => {
  const failed = readSchedule('o/r', SHA, () => {
    throw new Error('HTTP 500');
  });
  assert.equal(failed.scheduleSkip, false);
  assert.equal(pickLanes({ event: 'schedule', ...failed }).full, true);
});

test('ci.yml still gates ci-ok on every lane job and passes the new inputs', () => {
  const ci = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  assert.match(ci, /all\(\.\[\]; \.result == "success" or \.result == "skipped"\)/);
  assert.match(ci, /needs: \[changes, go, cli-e2e, frontend, installer, mobile\]/);
  assert.match(ci, /linux: \$\{\{ needs\.changes\.outputs\.windows_only != 'true' \}\}/);
});

// ---- the Windows installer jobs (build, install/update/uninstall, switch script) ----

test('the installer test starts only on paths that can break installing, updating, the daemon start or the switch', () => {
  const starts = [
    'frontend/src/main.ts',
    'frontend/forge.config.ts',
    'frontend/package.json',
    'frontend/src/main/auto-updater.ts',
    'frontend/src/main/daemon-staging.ts',
    'frontend/src/main/update-relaunch-flag.ts',
    'frontend/src/main/process-start.ts',
    'frontend/src/shared/daemon-url.ts',
    'frontend/makers/maker-nsis.ts',
    'frontend/makers/update-feed.ts',
    'frontend/makers/release-feed.ts',
    'frontend/assets/windows/installer.nsh',
    'frontend/scripts/build-daemon.mjs',
    'backend/cmd/ao/main.go',
    'backend/internal/daemon/daemon.go',
    'backend/internal/agentlaunch/env.go',
    'backend/internal/httpd/server.go',
    'backend/go.mod',
    'scripts/windows-installer/e2e/run.ps1',
    'scripts/windows-installer/e2e/fake-feed.mjs',
    '.github/workflows/windows-installer-e2e.yml',
  ];
  for (const path of starts) assert.ok(pickLanes(pr([path])).lanes.includes('installer'), path);
  const stays = [
    // too broad before: the whole main process, the whole httpd tree, the lock files
    'frontend/src/main/browser-view-host.ts',
    'frontend/src/main/tray.ts',
    'frontend/src/main/window-chrome.ts',
    'frontend/src/main/mac-update-progress.ts',
    'frontend/src/main/cli-link-fs.ts',
    'backend/internal/httpd/controllers/session.go',
    'backend/internal/httpd/router_test.go',
    'backend/go.sum',
    'backend/internal/mobilepwa/mobilepwa.go',
    'frontend/scripts/phone-app-inputs.mjs',
    'frontend/scripts/build-phone-app.mjs',
    'backend/internal/session_manager/a.go',
    'frontend/package-lock.json',
    'frontend/src/renderer/App.tsx',
    // unit tests of the files above
    'frontend/src/main/auto-updater.test.ts',
    'frontend/src/main/daemon-staging.test.ts',
    'frontend/makers/maker-nsis.test.ts',
    'frontend/makers/release-notes.ts',
    'backend/internal/daemon/daemon_test.go',
    // the switch script has its own job
    'scripts/windows-installer/switch-to-installed.ps1',
    'scripts/windows-installer/e2e/switch.ps1',
    'scripts/daily-ao/update-daily-ao.ps1',
  ];
  for (const path of stays) assert.ok(!pickLanes(pr([path])).lanes.includes('installer'), path);
});

test('the switch script test starts only for the switch script, the daily scripts and its own test', () => {
  const starts = [
    'scripts/windows-installer/switch-to-installed.ps1',
    'scripts/windows-installer/check-switch.ps1',
    'scripts/windows-installer/e2e/switch.ps1',
    'scripts/windows-installer/e2e/daily-sim/start-daily-ao.ps1',
    'scripts/daily-ao/daily-ao-common.ps1',
    '.github/workflows/windows-installer-e2e.yml',
  ];
  for (const path of starts) assert.ok(pickLanes(pr([path])).lanes.includes('switch'), path);
  for (const path of ['frontend/src/main/auto-updater.ts', 'backend/internal/daemon/daemon.go', 'scripts/windows-installer/e2e/run.ps1', 'frontend/makers/maker-nsis.ts']) {
    assert.ok(!pickLanes(pr([path])).lanes.includes('switch'), path);
  }
  // and a switch-script change does not start the install, update and uninstall test
  assert.deepEqual(pickLanes(pr(['scripts/windows-installer/switch-to-installed.ps1'])).lanes, ['switch', 'config']);
  assert.ok(!pickLanes(pr(['scripts/daily-ao/daily-ao-common.ps1'])).lanes.includes('installer'));
});

test('a draft PR never starts the installer jobs, even with the label', () => {
  const none = { lanes: [], full: false, macos: false, vitest: '' };
  assert.deepEqual(pickLanes(pr(['frontend/src/main.ts', 'scripts/daily-ao/a.ps1'], { draft: true, labels: ['ci:installer', 'ci:full'] })), none);
});

test('the installer jobs also start for a label, in weekly and manual runs, and when the files are unknown', () => {
  assert.deepEqual(pickLanes(pr(['README.md'], { labels: ['ci:installer'] })).lanes, ['installer', 'switch']);
  assert.ok(pickLanes({ event: 'schedule' }).lanes.includes('installer'));
  assert.ok(pickLanes({ event: 'schedule' }).lanes.includes('switch'));
  assert.ok(pickLanes({ event: 'workflow_dispatch' }).lanes.includes('installer'));
  assert.ok(pickLanes({ event: 'push', files: null }).lanes.includes('installer'));
  assert.ok(pickLanes(push(Array.from({ length: 3000 }, (_, i) => `docs/${i}.md`))).lanes.includes('switch'));
});

test('a push to main starts the installer jobs only when installer paths changed, so a release is gated', () => {
  assert.ok(!pickLanes(push(['backend/a.go', 'frontend/src/renderer/a.ts'])).lanes.includes('installer'));
  assert.ok(!pickLanes(push(['backend/a.go'])).lanes.includes('switch'));
  const pick = pickLanes(push(['frontend/src/main/auto-updater.ts']));
  assert.equal(pick.full, true);
  assert.ok(pick.lanes.includes('installer'));
  assert.ok(!pick.lanes.includes('switch'));
  assert.ok(pickLanes(push(['scripts/daily-ao/a.ps1', 'backend/a.go'])).lanes.includes('switch'));
  // a workflow edit that is not the installer workflow does not
  assert.ok(!pickLanes(push(['.github/workflows/go.yml'])).lanes.includes('installer'));
  assert.ok(pickLanes(push(['.github/workflows/windows-installer-e2e.yml'])).lanes.includes('installer'));
});

test('a merge whose PR run proved the installer jobs does not run them again, and a script-only merge is independent', () => {
  const pick = pickLanes(push(['frontend/src/main/auto-updater.ts'], { provenPr: true }));
  assert.equal(pick.windowsOnly, true);
  assert.ok(!pick.lanes.includes('installer'));
  // a script-only merge is independent too, and its proven PR run covers the installer jobs
  const scripts = pickLanes(push(['scripts/windows-installer/e2e/run.ps1'], { provenPr: true }));
  assert.deepEqual(scripts.lanes, ['config']);
  assert.equal(scripts.full, false);
});

test('a push that is not a proven PR merge still runs the installer jobs its files hit, even when the rest is independent', () => {
  for (const extra of [{}, { provenPr: false }]) {
    const run = pickLanes(push(['scripts/windows-installer/e2e/run.ps1'], extra));
    assert.deepEqual(run.lanes, ['installer', 'config']);
    assert.equal(run.full, false);
    assert.deepEqual(pickLanes(push(['scripts/daily-ao/daily-ao-common.ps1', 'README.md'], extra)).lanes, ['switch', 'config']);
  }
  assert.deepEqual(pickLanes(push(['scripts/windows-installer/switch-to-installed.ps1'], { provenPr: true })).lanes, ['config']);
});

test('a proven PR run needs the installer job when its files called for it', () => {
  assert.equal(jobsProveLanes(['frontend', 'installer'], jobs('frontend / typecheck')), false);
  assert.equal(jobsProveLanes(['frontend', 'installer'], jobs('frontend / typecheck', 'installer / Build next')), true);
  assert.equal(jobsProveLanes(['switch'], jobs('installer / Switch script on a clean runner')), true);
});

// ---- macOS ----

test('nothing but macOS paths, labels and the weekly run starts a macOS job', () => {
  const macosPaths = ['frontend/native/a.swift', 'frontend/assets/icon.icns', 'frontend/assets/dmg/a.png', 'frontend/scripts/build-wake-helper.mjs', 'frontend/scripts/build-update-helper.mjs'];
  for (const path of macosPaths) {
    assert.equal(pickLanes(pr([path])).macos, true, path);
    assert.equal(pickLanes(push([path])).macos, true, path);
  }
  const others = ['backend/a.go', 'frontend/src/main/auto-updater.ts', 'frontend/src/renderer/a.tsx', '.github/workflows/frontend.yml', '.github/workflows/cli-e2e.yml', '.github/workflows/ci.yml', '.github/actions/macos-signing-setup/action.yml', 'scripts/ci-lanes.mjs', 'scripts/windows-installer/e2e/run.ps1', 'package.json'];
  for (const path of others) {
    assert.equal(pickLanes(pr([path])).macos, false, `PR ${path}`);
    assert.equal(pickLanes(push([path])).macos, false, `push ${path}`);
    assert.ok(!pickLanes(pr([path])).lanes.includes('mac-native'), `PR ${path}`);
  }
  assert.equal(pickLanes(pr(['README.md'], { labels: ['ci:macos'] })).macos, true);
  assert.equal(pickLanes(pr(['README.md'], { labels: ['ci:full'] })).macos, true);
  assert.equal(pickLanes({ event: 'schedule' }).macos, true);
  assert.equal(pickLanes({ event: 'push', files: null }).macos, true);
});

// ---- docs, release notes and tests ----

test('a PR that changes only docs starts no lane', () => {
  assert.deepEqual(pickLanes(pr(['frontend/docs/desktop-release.md', 'docs/windows-installer.md', 'README.md'])).lanes, []);
  // the merge of such a PR is independent too, so it does not start a full run
  assert.deepEqual(pickLanes(push(['frontend/docs/desktop-release.md'])), { lanes: [], full: false, macos: false, vitest: '' });
});

test('a PR that changes only a release note runs only the vitest file that reads the notes', () => {
  const pick = pickLanes(pr(['frontend/release-notes/nieuwe-knop.md']));
  assert.deepEqual(pick.lanes, ['frontend']);
  assert.equal(pick.vitest, 'makers/release-notes.test.ts');
  assert.deepEqual(pickLanes(pr(['frontend/release-notes/a.md', 'frontend/release-notes/b.md'])).vitest, 'makers/release-notes.test.ts');
});

test('the three real-Electron httpd tests start the boundary lane when they change', () => {
  for (const name of ['browser_boundary', 'mobile_origin', 'terminal_mux_origin']) {
    assert.deepEqual(pickLanes(pr([`backend/internal/httpd/${name}_test.go`])).lanes, ['go', 'boundary'], name);
  }
  assert.deepEqual(pickLanes(pr(['backend/internal/httpd/router_test.go'])).lanes, ['go']);
});

test('a PR that changes only frontend unit tests runs typecheck and the related vitest files, not the renderer smoke or the Electron boundary', () => {
  const pick = pickLanes(pr(['frontend/src/renderer/components/a.test.tsx', 'frontend/src/main/b.test.ts']));
  assert.deepEqual(pick.lanes, ['frontend']);
  assert.equal(pick.vitest, 'src/renderer/components/a.test.tsx src/main/b.test.ts');
  assert.deepEqual(pickLanes(pr(['packages/product-ui/src/a.test.ts'])).lanes, ['frontend', 'product-ui']);
  // the Playwright specs and test helpers outside the unit tests still run the smoke
  assert.deepEqual(pickLanes(pr(['frontend/e2e/chat.spec.ts'])).lanes, ['frontend', 'renderer', 'boundary']);
  // the vitest setup files run the whole suite, but not the smoke
  const setup = pickLanes(pr(['frontend/src/renderer/test/setup.ts']));
  assert.deepEqual(setup.lanes, ['frontend']);
  assert.equal(setup.vitest, 'all');
});

test('a PR that changes only Go tests runs the Go lane, and the CLI e2e only for its own tests', () => {
  assert.deepEqual(pickLanes(pr(['backend/internal/session_manager/a_test.go'])).lanes, ['go']);
  assert.deepEqual(pickLanes(pr(['backend/internal/httpd/controllers/a_test.go'])).lanes, ['go']);
  assert.deepEqual(pickLanes(pr(['backend/internal/cli/e2e_test.go'])).lanes, ['go', 'cli-e2e']);
  assert.deepEqual(pickLanes(pr(['backend/internal/session_manager/a.go'])).lanes, ['go', 'cli-e2e']);
});

test('a PR that changes only a CI script test starts only the config lane', () => {
  assert.deepEqual(pickLanes(pr(['scripts/ci-sharding.test.mjs'])).lanes, ['config']);
  assert.deepEqual(pickLanes(pr(['scripts/create-migration.test.mjs'])).lanes, ['config']);
});

// ---- workflow edits ----

test('a workflow edit starts the lanes of that workflow and the vitest files that read workflow files', () => {
  const goYml = pickLanes(pr(['.github/workflows/go.yml']));
  assert.deepEqual(goYml.lanes, ['go', 'frontend', 'config']);
  assert.match(goYml.vitest, /^release-workflows\.test\.ts makers\/release-feed\.test\.ts /);
  assert.notEqual(goYml.vitest, 'all');
  assert.deepEqual(pickLanes(pr(['.github/workflows/mobile.yml'])).lanes, ['frontend', 'mobile', 'config']);
  assert.deepEqual(pickLanes(pr(['.github/workflows/frontend.yml'])).lanes, ['frontend', 'renderer', 'boundary', 'product-ui', 'config']);
  assert.deepEqual(pickLanes(pr(['.github/workflows/windows-installer-e2e.yml'])).lanes, ['frontend', 'installer', 'switch', 'config']);
  assert.deepEqual(pickLanes(pr(['.github/workflows/gitleaks.yml'])).lanes, ['frontend', 'config']);
  // the files that route every lane still run every lane, in full vitest
  for (const path of ['.github/workflows/ci.yml', '.github/actions/setup-go-cached/action.yml', 'scripts/ci-lanes.mjs']) {
    const pick = pickLanes(pr([path]));
    assert.deepEqual(pick.lanes, everyLane, path);
    assert.equal(pick.vitest, 'all', path);
  }
});

test('a push that merges a proven PR runs the Windows jobs only for the lanes its files touched', () => {
  assert.deepEqual(pickLanes(push(['frontend/src/renderer/a.ts'], { provenPr: true })), { lanes: [], full: false, macos: false, vitest: '', windowsOnly: true });
  assert.deepEqual(pickLanes(push(['backend/a.go'], { provenPr: true })).lanes, ['go', 'cli-e2e']);
  assert.deepEqual(pickLanes(push(['test/cli/Dockerfile'], { provenPr: true })).lanes, ['cli-e2e']);
  assert.deepEqual(pickLanes(push(['contracts/session-start-interface.json'], { provenPr: true })).lanes, ['go']);
});

test('ci.yml starts the installer jobs from the lane picks and the installer workflow keeps its own guards', () => {
  const ci = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  assert.match(ci, /uses: \.\/\.github\/workflows\/windows-installer-e2e\.yml/);
  assert.match(ci, /contains\(fromJSON\(needs\.changes\.outputs\.lanes\), 'installer'\)/);
  assert.match(ci, /contains\(fromJSON\(needs\.changes\.outputs\.lanes\), 'switch'\)/);
  assert.doesNotMatch(ci, /pull_request_target/);
});

// ---- proving a PR run from the job names of ci.yml ----

test('every lane maps to a job or step that ci.yml really has', () => {
  const ci = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const jobIds = [...ci.matchAll(/^  ([a-z0-9-]+):\s*$/gm)].map(match => match[1]);
  for (const [lane, name] of Object.entries(LANE_JOBS)) {
    if (name.includes(': ')) {
      const [job, step] = name.split(': ');
      assert.ok(jobIds.includes(job), `lane ${lane}: ci.yml has no job ${job}`);
      assert.ok(ci.includes(`- name: ${step}`), `lane ${lane}: ci.yml has no step ${step}`);
    } else {
      assert.ok(jobIds.includes(name), `lane ${lane}: ci.yml has no job ${name}`);
    }
  }
  for (const lane of Object.keys(LANES)) {
    if (lane !== 'mac-native') assert.ok(LANE_JOBS[lane], `lane ${lane} has no job to prove it`);
  }
});

test('a real PR run proves the config lane only when the CI script tests ran', () => {
  const real = [
    ['changes', 'success'],
    ['go / backend-core (0)', 'success'],
    ['ci-ok', 'success'],
    ['ci-ok: Test CI scripts', 'success'],
  ].map(([name, conclusion]) => ({ name, conclusion }));
  assert.equal(jobsProveLanes(['config'], real), true);
  assert.equal(jobsProveLanes(['go', 'config'], real), true);
  // a draft run: ci-ok is green but the step was skipped
  const draft = [['changes', 'success'], ['ci-ok', 'success'], ['ci-ok: Test CI scripts', 'skipped']].map(([name, conclusion]) => ({ name, conclusion }));
  assert.equal(jobsProveLanes(['config'], draft), false);
  assert.equal(jobsProveLanes(['config'], draft.slice(0, 2)), false);
  assert.equal(jobsProveLanes(['config'], real.map(job => (job.name === 'ci-ok: Test CI scripts' ? { ...job, conclusion: 'failure' } : job))), false);
});

test('a merged PR that only touched .github or scripts can be proven, so main runs only what its files need', () => {
  const files = [{ status: 'modified', filename: 'scripts/ci-sharding.test.mjs' }];
  const api = fakeGh(prRoutes({ 'runs/7/jobs': 'changes\tsuccess\nci-ok\tsuccess\nci-ok: Test CI scripts\tsuccess\n' }));
  assert.equal(provenMergedPr('o/r', BEFORE, SHA, files, api), true);
  const draftApi = fakeGh(prRoutes({ 'runs/7/jobs': 'changes\tsuccess\nci-ok\tsuccess\n' }));
  assert.equal(provenMergedPr('o/r', BEFORE, SHA, files, draftApi), false);
});

test('readPush asks the jobs API for the CI script test step as well as the jobs', () => {
  const seen = [];
  provenMergedPr('o/r', BEFORE, SHA, files, (...args) => {
    seen.push(args.join(' '));
    return fakeGh(prRoutes())(...args);
  });
  assert.ok(seen.some(call => call.includes('Test CI scripts')));
});
