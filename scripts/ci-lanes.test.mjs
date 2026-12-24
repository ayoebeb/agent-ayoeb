import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { jobsProveLanes, LANES, outputs, pickLanes, provenMergedPr, readPush, readSchedule } from './ci-lanes.mjs';

const pr = (paths, extra = {}) => ({
  event: 'pull_request',
  files: paths.map(path => (typeof path === 'string' ? { status: 'modified', filename: path } : path)),
  ...extra,
});
const everyLane = Object.keys(LANES).filter(lane => lane !== 'mac-native');

const push = (paths, extra = {}) => ({
  event: 'push',
  baselineGreen: true,
  files: paths.map(path => (typeof path === 'string' ? { status: 'modified', filename: path } : path)),
  ...extra,
});
const allLanes = Object.keys(LANES);
const withoutMacos = allLanes.filter(lane => lane !== 'mac-native');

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
    assert.deepEqual(pickLanes(push([path])), { lanes: allLanes, full: true, macos: true, vitest: 'all' }, path);
  }
});

test('a push that changes a workflow or the lane rules runs every lane in full, with macOS', () => {
  const full = { lanes: allLanes, full: true, macos: true, vitest: 'all' };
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
  assert.deepEqual(pickLanes(push(['scripts/daily-ao/update.ps1'])), { ...none, lanes: ['config'] });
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
  assert.deepEqual(pick.lanes, ['frontend', 'boundary']);
  assert.equal(pick.vitest, 'src/renderer/a.ts src/renderer/a.test.ts');
  assert.equal(pick.macos, false);
});

test('an httpd change runs Go, CLI E2E and the Electron boundary', () => {
  assert.deepEqual(pickLanes(pr(['backend/internal/httpd/server.go'])).lanes, ['go', 'cli-e2e', 'boundary']);
});

test('files backend tests and Go CI read from outside backend/ run the Go lane', () => {
  assert.deepEqual(pickLanes(pr(['contracts/session-start-interface.json'])).lanes, ['go']);
  assert.deepEqual(pickLanes(pr(['go.work'])).lanes, ['go']);
  assert.deepEqual(pickLanes(pr(['.github/scripts/go-test-parallel.sh'])).lanes, ['go', 'config']);
  assert.ok(pickLanes(pr(['frontend/scripts/prepare-cloudflared.mjs'])).lanes.includes('go'));
});

test('packages/shared reaches the frontend and mobile, with all vitest files', () => {
  const pick = pickLanes(pr(['packages/shared/theme/palette.ts']));
  assert.deepEqual(pick.lanes, ['frontend', 'boundary', 'mobile']);
  assert.equal(pick.vitest, 'all');
});

test('a workflow edit runs every lane except native macOS', () => {
  const pick = pickLanes(pr(['.github/workflows/ci.yml']));
  assert.deepEqual(pick.lanes, everyLane);
  assert.equal(pick.vitest, 'all');
  assert.equal(pick.macos, false);
});

test('labels select native coverage', () => {
  assert.deepEqual(pickLanes(pr(['frontend/src/main/a.ts'], { labels: ['ci:macos'] })).lanes, ['frontend', 'boundary', 'mac-native']);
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
  assert.equal(text, 'lanes=["mobile"]\nfrontend=false\nfull=false\nwindows_only=false\nmacos=false\nvitest=\n');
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
  assert.deepEqual(pick.lanes, ['go', 'cli-e2e', 'mac-native']);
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
  assert.equal(jobsProveLanes(['config'], jobs('config')), true);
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
  assert.match(ci, /needs: \[changes, go, cli-e2e, frontend, mobile, config\]/);
  assert.match(ci, /linux: \$\{\{ needs\.changes\.outputs\.windows_only != 'true' \}\}/);
});
