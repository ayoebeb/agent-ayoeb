import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

// frontend/docs is text nobody executes: it starts no frontend lane. Release notes do start it,
// but only for the one vitest file that reads them (see vitestTarget), not the renderer smoke.
const FRONTEND = /^(frontend\/(?!native\/|docs\/)|packages\/(product-ui|shared)\/)/;
const NOTE = /^frontend\/release-notes\//;
// What the Playwright renderer smoke and the real-Electron boundary read: product code and
// the e2e specs, not the vitest unit tests or their setup (those run in the vitest jobs).
const UNIT_TEST = /\.test\.(ts|tsx|mjs)$/;
const FRONTEND_RUNTIME = { test: path => FRONTEND.test(path) && !NOTE.test(path) && !UNIT_TEST.test(path) && !/^frontend\/src\/renderer\/test\//.test(path) };
const GO_TEST = /_test\.go$/;

// The Windows installer end-to-end test installs, updates and uninstalls the app for real
// (about 25 runner minutes), so it starts only on paths that can break installing, updating,
// starting the daemon or the way the window and the daemon outlive each other. Not here, on
// purpose: the renderer, the other main-process files (browser panels, tray menus, window
// chrome, settings, IPC, the macOS updater), the API handlers under backend/internal/httpd/
// controllers, go.sum, package-lock.json and every unit test. They are covered by the vitest,
// Go and boundary lanes, and by the weekly run, which runs the installer test in full.
const INSTALLER_SCRIPTS = /^scripts\/windows-installer\/(?!(switch-to-installed|check-switch)\.ps1$|e2e\/(switch\.ps1|daily-sim\/))/;
const SWITCH_SCRIPTS = /^scripts\/windows-installer\/(switch-to-installed|check-switch)\.ps1$|^scripts\/windows-installer\/e2e\/(switch\.ps1|stub-agent\.go|daily-sim\/)|^scripts\/daily-ao\//;
const INSTALLER_BUILD_SCRIPTS = /^frontend\/scripts\/(build-(daemon|acp-runtime(-helpers)?|tmux|browser-extension)|acp-runtime-versions|tmux-version|go-version|ensure-browser-runtime|prepare-(agent-browser|cloudflared))\.mjs$/;
const INSTALLER = [
  /^frontend\/(src\/main\.ts|forge\.config\.ts|package\.json)$/,
  /^frontend\/src\/(main\/(daemon-[\w-]+|auto-updater|release-updates|update-[\w-]+|daily-update|feature-builds|process-start|desktop-quit|quit-confirm|tray-lifecycle)|shared\/daemon-[\w-]+)\.ts$/,
  /^frontend\/makers\/(maker-nsis|update-feed|release-feed)\.ts$/,
  /^frontend\/assets\/windows\//,
  INSTALLER_BUILD_SCRIPTS,
  /^backend\/cmd\/ao\/(?!.*_test\.go$)/,
  // agentlaunch decides how the daemon starts an agent process (executable, environment, login
  // shell); step 3 of the test starts a session through it. It changes rarely, so it is worth the run.
  /^backend\/internal\/(daemon|agentlaunch)\/(?!.*_test\.go$)/,
  /^backend\/internal\/httpd\/(router|server|lan_listener)\.go$/,
  /^backend\/go\.mod$/,
  INSTALLER_SCRIPTS,
];
// The switch script test uses the old-app stand-in and a released installer; it needs the
// switch script, the daily scripts it reuses, and its own test.
const SWITCH = [SWITCH_SCRIPTS];

export const LANES = {
  go: [/^backend\//, /^pricing\//, /^go\.work(\.sum)?$/, /^contracts\/session-start-interface\.json$/, /^frontend\/scripts\/prepare-cloudflared\.mjs$/, /^frontend\/src\/api\/schema\.ts$/, /^package(-lock)?\.json$/, /^\.github\/scripts\/go-test-parallel\.sh$/],
  // The Go e2e suite (build tag e2e) lives in backend/internal/cli; other Go tests are the go lane's.
  'cli-e2e': [/^backend\/(?!.*_test\.go$)/, /^backend\/internal\/cli\/.*_test\.go$/, /^test\/cli\//],
  frontend: [FRONTEND],
  renderer: [FRONTEND_RUNTIME],
  // The three real-Electron tests are skipped in the go lane without AO_*_ELECTRON; only this lane runs them.
  boundary: [FRONTEND_RUNTIME, /^backend\/internal\/httpd\/(?!.*_test\.go$)/, /^backend\/internal\/httpd\/(browser_boundary|mobile_origin|terminal_mux_origin)_test\.go$/],
  installer: INSTALLER,
  switch: SWITCH,
  'product-ui': [/^packages\/product-ui\//],
  mobile: [/^packages\/(mobile|shared)\//],
  'mac-native': [/^frontend\/native\//, /^frontend\/scripts\/build-(mac|update|wake|dictation)/, /^frontend\/assets\/(icon\.icns$|dmg\/)/],
  config: [/^\.github\//, /^scripts\//],
};

export const FRONTEND_WORKFLOW_LANES = ['frontend', 'renderer', 'boundary', 'product-ui', 'mac-native'];

// The lanes that run the Windows installer jobs. They run on their own paths, on a manual
// ci:installer label, and in every full or weekly run; not on every push to main.
const WINDOWS_E2E_LANES = ['installer', 'switch'];

const EVERY_LANE = /^(\.github\/(workflows|actions)\/|scripts\/ci-lanes\.mjs$)/;
// On a PR only these set up or route every lane. Any other workflow file starts the lanes it
// implements (WORKFLOW_LANES below) and the vitest files that read workflow files.
const ROUTER = /^(\.github\/actions\/|\.github\/workflows\/ci\.yml$|scripts\/ci-lanes\.mjs$)/;
const WORKFLOW_LANES = {
  'go.yml': ['go'],
  'cli-e2e.yml': ['cli-e2e'],
  'frontend.yml': ['frontend', 'renderer', 'boundary', 'product-ui'],
  'mobile.yml': ['mobile'],
  'windows-installer-e2e.yml': WINDOWS_E2E_LANES,
};
// Vitest files (relative to frontend/) that read workflow files and what they pin.
const WORKFLOW_TESTS = [
  'release-workflows.test.ts',
  'makers/release-feed.test.ts',
  'makers/update-feed.test.ts',
  'makers/windows-installer-e2e-workflow.test.ts',
  'makers/windows-installer-workflow.test.ts',
];
const WORKFLOW_FILE = /^\.github\/(workflows|actions)\//;
const ALL_VITEST = /^(frontend\/(package(-lock)?\.json|vite[^/]*\.ts|vitest[^/]*\.ts|tsconfig[^/]*\.json|src\/renderer\/test\/|scripts\/)|packages\/(product-ui|shared)\/)/;
const FILE_LIMIT = 3000;

// Paths known to be read by none of the heavy suites (Go, CLI E2E, frontend, the
// Electron boundary, native Windows and macOS). A push to main whose files all
// match one of these changes nothing those suites could see, so they were already
// run, in full, on the commit before it.
//
// This is an allowlist on purpose. A path that matches no lane rule is not proof
// that nothing reads it (contracts/, translations/, integrations/, flake.nix,
// desktop-version-floor.json and the like match no rule), and on a PR such a path
// runs no lane, so the full run on the push is the only check it gets. Anything
// not listed here runs in full.
const INDEPENDENT_PATHS = [
  /^(README|AGENTS|CLAUDE|CONTEXT|CONTRIBUTING|DESIGN)\.md$/,
  /^docs\/.+\.md$/,
  // Release docs are text only the release workflow reads.
  /^frontend\/docs\//,
  /^scripts\//,
  /^\.github\/(?!workflows\/|actions\/)/,
  /^packages\/mobile\//,
];

// The allowlisted paths that start a lane do not start a heavy one, but a path
// can be allowlisted and still match a heavy lane's rule (.github/scripts/
// go-test-parallel.sh is the Go lane's), so a push must also start only these.
const INDEPENDENT_LANES = ['config', 'mobile'];

// `files` is null when the changed files are unknown (a push whose diff could not
// be read), which always runs every lane.
//
// `baselineGreen` says the commit a push builds on had a successful CI run. Skipping
// the heavy suites rests on that run having covered everything the push did not
// change, so without it every lane runs. A run that a newer push cancelled, or that
// failed, is not a baseline.
//
// `provenPr` says the pushed commit is the merge of a PR whose head commit had a real
// CI run (the lane jobs ran, they did not just end green like a draft run does). A PR
// run never runs the Windows jobs, so such a push only needs those two.
//
// `scheduleSkip` says main has not moved since the last green full weekly run.
export function pickLanes({ event, draft = false, base = 'main', fork = false, labels = [], files = null, baselineGreen = false, provenPr = false, scheduleSkip = false }) {
  if (event === 'schedule' && scheduleSkip) {
    return { lanes: [], full: false, macos: false, vitest: '' };
  }
  if (event === 'pull_request' && !draft && base !== 'main' && fork) {
    throw new Error(`This fork PR targets ${base}. CI cannot re-run it when it moves to main, so ci-ok stays red: target main and push again.`);
  }
  if (event === 'pull_request' && (draft || base !== 'main')) {
    return { lanes: [], full: false, macos: false, vitest: '' };
  }
  const known = files ?? [];
  const paths = known.flatMap(file => [file.filename, file.previous_filename].filter(Boolean));
  const hit = lane =>
    paths.some(path => LANES[lane].some(rule => rule.test(path))) ||
    (lane === 'frontend' && paths.some(path => WORKFLOW_FILE.test(path))) ||
    paths.some(path => WORKFLOW_LANES[/^\.github\/workflows\/([^/]+)$/.exec(path)?.[1]]?.includes(lane));
  const independentPush =
    event === 'push' &&
    baselineGreen &&
    known.length > 0 &&
    known.length < FILE_LIMIT &&
    paths.every(path => INDEPENDENT_PATHS.some(rule => rule.test(path))) &&
    !paths.some(path => EVERY_LANE.test(path)) &&
    Object.keys(LANES).every(lane => INDEPENDENT_LANES.includes(lane) || WINDOWS_E2E_LANES.includes(lane) || !hit(lane));
  const windowsOnly =
    event === 'push' &&
    !independentPush &&
    provenPr &&
    known.length > 0 &&
    known.length < FILE_LIMIT &&
    !paths.some(path => EVERY_LANE.test(path)) &&
    !labels.includes('ci:full');
  const full = (event !== 'pull_request' && !independentPush && !windowsOnly) || labels.includes('ci:full');
  const every = full || known.length >= FILE_LIMIT || paths.some(path => (event === 'pull_request' ? ROUTER : EVERY_LANE).test(path));
  // Weekly and manual runs, and a push whose files are unknown, run the installer jobs too.
  const unknownPush = event === 'push' && (known.length === 0 || known.length >= FILE_LIMIT);
  const windowsE2e = lane =>
    (event !== 'push' && event !== 'pull_request') ||
    unknownPush ||
    labels.includes('ci:full') ||
    labels.includes('ci:installer') ||
    hit(lane);
  // Each native macOS job bills ten minutes for every one it runs, and the owner uses Windows
  // and iPhone only. They run when macOS paths change (on a PR or a push), on the weekly
  // schedule and manual runs, when the changed files of a push are unknown, and when a PR
  // carries the ci:macos or ci:full label. A change to a workflow file or the lane rules does
  // not start them: the weekly run covers that.
  const nativeAlways =
    event === 'pull_request' ? labels.includes('ci:full') : event !== 'push' || known.length === 0 || known.length >= FILE_LIMIT;
  const macos = nativeAlways || labels.includes('ci:macos') || hit('mac-native');
  if (windowsOnly) {
    // The PR already ran every Linux lane. What a PR never runs are the Windows jobs
    // of these two lanes, so they run when the push touched what the lane reads (a
    // frontend-only merge cannot change them), and macOS keeps its own rule.
    const lanes = [...['go', 'cli-e2e'].filter(hit), ...(macos ? ['mac-native'] : [])];
    return { lanes, full: false, macos, vitest: '', windowsOnly: true };
  }
  const lanes = Object.keys(LANES).filter(lane => {
    if (lane === 'mac-native') return macos;
    // Only a push whose PR run is proven to have run these jobs skips them; a direct push or a
    // merge whose PR run was red, cancelled or never ran them runs the lanes its files hit.
    if (WINDOWS_E2E_LANES.includes(lane)) return !(independentPush && provenPr) && windowsE2e(lane);
    return every || hit(lane);
  });
  return { lanes, full, macos, vitest: vitestTarget(lanes, every || paths.some(path => ALL_VITEST.test(path)), known) };
}

function vitestTarget(lanes, all, files) {
  if (!lanes.includes('frontend')) return '';
  const related = files
    .filter(file => file.status !== 'removed' && file.filename.startsWith('frontend/') && FRONTEND.test(file.filename) && !NOTE.test(file.filename))
    .map(file => file.filename.slice('frontend/'.length));
  // A workflow file is read by a few vitest files; name them so the whole suite is not needed.
  if (files.some(file => WORKFLOW_FILE.test(file.filename))) related.push(...WORKFLOW_TESTS);
  // makers/release-notes.test.ts reads every note file, which vitest related cannot see.
  if (files.some(file => NOTE.test(file.filename))) related.push('makers/release-notes.test.ts');
  if (all || related.length === 0 || related.some(path => /\s/.test(path))) return 'all';
  return related.join(' ');
}

export function outputs(pick) {
  return [
    `lanes=${JSON.stringify(pick.lanes)}`,
    `frontend=${pick.lanes.some(lane => FRONTEND_WORKFLOW_LANES.includes(lane))}`,
    `installer=${pick.lanes.includes('installer')}`,
    `switch=${pick.lanes.includes('switch')}`,
    `full=${pick.full}`,
    `windows_only=${pick.windowsOnly === true}`,
    `macos=${pick.macos}`,
    `vitest=${pick.vitest}`,
  ].join('\n') + '\n';
}

function gh(...args) {
  return execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
}

export function readPullRequest(repo, number, api = gh) {
  const pr = JSON.parse(api('api', `repos/${repo}/pulls/${number}`));
  const files = api('api', '--paginate', `repos/${repo}/pulls/${number}/files`, '--jq', '.[] | [.status, .filename, .previous_filename // ""] | @tsv')
    .split('\n')
    .filter(Boolean)
    .map(line => {
      const [status, filename, previous] = line.split('\t');
      return { status, filename, previous_filename: previous || undefined };
    });
  const fork = pr.head.repo?.full_name !== pr.base.repo.full_name;
  return { draft: pr.draft, base: pr.base.ref, fork, labels: pr.labels.map(label => label.name), files };
}

// What a push to main changed, and whether the commit it builds on had a
// successful CI run. Either one unknown (a first push, a force push, a compare or
// API call that fails, a run a newer push cancelled) makes every lane run.
export function readPush(repo, before, sha, api = gh) {
  const unknown = { files: null, baselineGreen: false };
  if (!before || /^0+$/.test(before)) return unknown;
  try {
    const lines = api('api', '--paginate', `repos/${repo}/compare/${before}...${sha}`, '--jq', '.status, (.files[] | [.status, .filename, .previous_filename // ""] | @tsv)')
      .split('\n')
      .filter(Boolean);
    const statuses = lines.filter(line => !line.includes('\t'));
    if (statuses.length === 0 || statuses.some(status => status !== 'ahead' && status !== 'identical')) return unknown;
    const files = lines
      .filter(line => line.includes('\t'))
      .map(line => {
        const [status, filename, previous] = line.split('\t');
        return { status, filename, previous_filename: previous || undefined };
      });
    // The compare API lists at most 300 files a page, so a list that long may be
    // only the first page of a bigger push.
    if (files.length >= 300) return unknown;
    // Newest first. A push to main cancels the run still going for the one before
    // it, so that run only counts if it finished green.
    const conclusion = api('api', `repos/${repo}/actions/workflows/ci.yml/runs?head_sha=${before}&event=push&per_page=1`, '--jq', '.workflow_runs[0].conclusion // ""').trim();
    const baselineGreen = conclusion === 'success';
    return { files, baselineGreen, provenPr: provenMergedPr(repo, before, sha, files, api) };
  } catch (error) {
    console.error(`could not read the push, so every lane runs: ${error.message}`);
    return unknown;
  }
}

const CONFIG_STEP = 'ci-ok: Test CI scripts';
// The job each lane's work shows up as in a run. A draft run ends green too, but
// starts none of these jobs, so a lane only counts as run when its job succeeded.
// The names are the jobs of ci.yml as the jobs API lists them: a called workflow's jobs read
// "<caller> / <job>". The config lane has no job of its own: its tests are a step of ci-ok, listed
// below as "ci-ok: Test CI scripts" (a draft run's ci-ok skips that step, so it proves nothing).
export const LANE_JOBS = { go: 'go', 'cli-e2e': 'cli-e2e', frontend: 'frontend', renderer: 'frontend', boundary: 'frontend', 'product-ui': 'frontend', mobile: 'mobile', config: CONFIG_STEP, installer: 'installer', switch: 'installer' };

// Whether the jobs of a PR run show that every lane the PR's files called for ran
// and passed. No lane called for (nothing to see in the jobs) proves nothing, so a
// draft run can never pass: it has none of these jobs.
export function jobsProveLanes(lanes, jobs) {
  const wanted = [...new Set(lanes.map(lane => LANE_JOBS[lane]).filter(Boolean))];
  if (wanted.length === 0 || !Array.isArray(jobs)) return false;
  const isLaneJob = (job, name) => job.name === name || job.name?.startsWith(`${name} /`);
  if (jobs.some(job => job.conclusion === 'failure' || job.conclusion === 'cancelled' || job.conclusion === 'timed_out')) return false;
  return wanted.every(name => jobs.some(job => isLaneJob(job, name) && job.conclusion === 'success'));
}

// Whether the commit pushed to main is the one merge of a PR whose head commit had a
// real, green CI run. Any doubt (no PR, several commits, an API error) is false.
export function provenMergedPr(repo, before, sha, files, api = gh) {
  try {
    const total = Number(api('api', `repos/${repo}/compare/${before}...${sha}`, '--jq', '.total_commits').trim());
    if (total !== 1) return false;
    const prs = JSON.parse(api('api', `repos/${repo}/commits/${sha}/pulls`)).filter(
      pr => pr.merged_at && pr.merge_commit_sha === sha && pr.base?.ref === 'main',
    );
    if (prs.length !== 1) return false;
    const head = prs[0].head.sha;
    const expected = pickLanes({ event: 'pull_request', files }).lanes;
    const runs = JSON.parse(api('api', `repos/${repo}/actions/workflows/ci.yml/runs?head_sha=${head}&event=pull_request&per_page=20`)).workflow_runs;
    return runs
      .filter(run => run.conclusion === 'success')
      .some(run => {
        const jobs = api('api', '--paginate', `repos/${repo}/actions/runs/${run.id}/jobs?per_page=100`, '--jq', '.jobs[] | ([.name, .conclusion // ""] | @tsv), (.name as $job | .steps[]? | select(.name == "Test CI scripts") | ["\($job): \(.name)", .conclusion // ""] | @tsv)')
          .split('\n')
          .filter(Boolean)
          .map(line => {
            const [name, conclusion] = line.split('\t');
            return { name, conclusion };
          });
        return jobsProveLanes(expected, jobs);
      });
  } catch (error) {
    console.error(`could not prove the PR run, so the Linux lanes run too: ${error.message}`);
    return false;
  }
}

// The weekly run is skipped when main is the commit the last green weekly run
// covered. Any doubt runs it.
export function readSchedule(repo, sha, api = gh) {
  try {
    const last = api('api', `repos/${repo}/actions/workflows/ci.yml/runs?event=schedule&status=success&branch=main&per_page=1`, '--jq', '.workflow_runs[0].head_sha // ""').trim();
    return { scheduleSkip: last !== '' && last === sha };
  } catch (error) {
    console.error(`could not read the last weekly run, so it runs: ${error.message}`);
    return { scheduleSkip: false };
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const event = process.env.GITHUB_EVENT_NAME;
  const repo = process.env.GITHUB_REPOSITORY;
  const input =
    event === 'pull_request'
      ? { event, ...readPullRequest(repo, process.env.PR) }
      : event === 'push'
        ? { event, ...readPush(repo, process.env.BEFORE, process.env.GITHUB_SHA) }
        : event === 'schedule'
          ? { event, ...readSchedule(repo, process.env.GITHUB_SHA) }
          : { event };
  const pick = pickLanes(input);
  console.error(JSON.stringify({ ...input, files: input.files?.length, ...pick }));
  process.stdout.write(outputs(pick));
}
