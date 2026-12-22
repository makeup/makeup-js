'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { automerge, bumpedPackages } = require('./dependabot-automerge.cjs');

function fixture() {
  const repository = { id: 123, default_branch: 'master' };
  const headSha = 'a'.repeat(40);
  const baseSha = 'b'.repeat(40);
  const run = {
    id: 987,
    event: 'pull_request',
    conclusion: 'success',
    workflow_id: 456,
    actor: { id: 49699333, login: 'dependabot[bot]', type: 'Bot' },
    triggering_actor: { id: 77, login: 'maintainer', type: 'User' },
    repository: { id: repository.id },
    head_repository: { id: repository.id },
    head_branch: 'dependabot/npm_and_yarn/example-2.0.1',
    head_sha: headSha,
    pull_requests: [{ number: 10 }],
  };
  const pr = {
    number: 10,
    state: 'open',
    draft: false,
    changed_files: 1,
    user: { id: 49699333, login: 'dependabot[bot]', type: 'Bot' },
    head: { repo: { id: repository.id }, ref: run.head_branch, sha: headSha },
    base: { repo: { id: repository.id }, ref: 'master', sha: baseSha },
    title: 'build(deps): bump example from 2.0.0 to 2.0.1',
  };
  const commit = {
    sha: headSha,
    author: { id: 49699333, login: 'dependabot[bot]', type: 'Bot' },
    committer: { login: 'web-flow' },
    commit: { verification: { verified: true } },
  };
  const state = {
    repository,
    run,
    pr,
    current: null,
    files: [{ filename: 'package-lock.json', status: 'modified' }],
    commits: [commit],
    totalCommits: 1,
    aheadBy: 1,
    alerts: [{
      state: 'open',
      dependency: {
        manifest_path: 'package-lock.json',
        package: { name: 'example' },
      },
    }],
    calls: [],
    logs: [],
    fail: null,
    mergeResult: { merged: true },
  };
  const endpoint = (name, data) => async params => {
    state.calls.push({ name, params });
    if (state.fail === name) throw new Error(`API failed: ${name}`);
    return { data: data() };
  };
  let prGets = 0;
  const github = {
    rest: {
      repos: {
        get: endpoint('repository', () => state.repository),
        compareCommitsWithBasehead: endpoint('comparison', () => ({
          base_commit: { sha: state.pr.base.sha },
          head_commit: { sha: state.run.head_sha },
          merge_base_commit: { sha: state.pr.base.sha },
          status: 'ahead',
          files: state.files,
          commits: state.commits,
          total_commits: state.totalCommits,
          ahead_by: state.aheadBy,
        })),
      },
      actions: {
        getWorkflow: endpoint('workflow', () => ({
          id: 456,
          path: '.github/workflows/tests.yml',
        })),
      },
      pulls: {
        get: endpoint('pr', () => (++prGets > 1 && state.current) || state.pr),
        list: endpoint('candidates', () => [state.pr]),
        createReview: endpoint('review', () => ({})),
        merge: endpoint('merge', () => state.mergeResult),
      },
      dependabot: {
        listAlertsForRepo: endpoint('alerts', () => state.alerts),
      },
    },
    paginate: async (method, params) => (await method(params)).data,
  };

  state.execute = () => automerge({
    github,
    context: {
      eventName: state.eventName || 'workflow_run',
      repo: { owner: 'makeup', repo: 'makeup-js' },
      payload: { workflow_run: state.run },
    },
    core: { info: message => state.logs.push(message) },
  });
  return state;
}

function assertNoPrivilegedCalls(fixtureState) {
  assert.equal(fixtureState.calls.some(call =>
    ['review', 'merge'].includes(call.name)), false);
}

test('merges a verified security update at the exact successful CI SHA', async () => {
  const f = fixture();
  await f.execute();
  const review = f.calls.find(call => call.name === 'review');
  const merge = f.calls.find(call => call.name === 'merge');
  assert.equal(review.params.commit_id, f.run.head_sha);
  assert.equal(merge.params.sha, f.run.head_sha);
  assert.equal(merge.params.merge_method, 'squash');
});

test('allows a maintainer rerun when Dependabot was the original CI actor', async () => {
  const f = fixture();
  await f.execute();
  assert.ok(f.calls.some(call => call.name === 'merge'));
});

test('supports grouped and ancestor update titles', async () => {
  assert.deepEqual(bumpedPackages('build(deps): bump tar and lerna'), ['tar', 'lerna']);
  assert.deepEqual(bumpedPackages('build(deps): bump a, b, and c'), ['a', 'b', 'c']);
  assert.deepEqual(bumpedPackages('build(deps): bump @babel/cli from 7.0 to 7.1'), ['@babel/cli']);

  const f = fixture();
  f.pr.title = 'build(deps): bump tar and example';
  f.alerts[0].dependency.package.name = 'tar';
  await f.execute();
  assert.ok(f.calls.some(call => call.name === 'merge'));
});

const rejected = {
  'fork CI run': f => { f.run.head_repository.id = 999; },
  'fork pull request': f => { f.pr.head.repo.id = 999; },
  'human-authored PR': f => { f.pr.user = { id: 77, login: 'maintainer', type: 'User' }; },
  'CI originally triggered by a human': f => { f.run.actor = { id: 77, login: 'maintainer', type: 'User' }; },
  'failed CI': f => { f.run.conclusion = 'failure'; },
  'non-PR CI': f => { f.run.event = 'push'; },
  'unexpected CI workflow': f => { f.run.workflow_id = 999; },
  'mismatched PR head SHA': f => { f.pr.head.sha = 'c'.repeat(40); },
  'mismatched comparison head SHA': f => { f.run.head_sha = 'c'.repeat(40); },
  'incomplete commit comparison': f => { f.totalCommits = 2; },
  'unverified Dependabot commit': f => { f.commits[0].commit.verification.verified = false; },
  'non-Dependabot commit in comparison': f => { f.commits[0].author.login = 'contributor'; },
  'changed package manifest': f => {
    f.pr.changed_files = 2;
    f.files.push({ filename: 'package.json', status: 'modified' });
  },
  'added lockfile instead of modifying existing lockfile': f => { f.files[0].status = 'added'; },
  'renamed lockfile': f => {
    f.files[0].status = 'renamed';
    f.files[0].previous_filename = 'old-lockfile.json';
  },
  'unrelated alert': f => { f.alerts[0].dependency.package.name = 'another-package'; },
  'alert from another manifest': f => { f.alerts[0].dependency.manifest_path = 'packages/app/package-lock.json'; },
  'title with shell syntax': f => { f.pr.title = 'build(deps): bump $(touch unsafe)'; },
};

for (const [name, mutate] of Object.entries(rejected)) {
  test(`rejects ${name} without approval or merge`, async () => {
    const f = fixture();
    mutate(f);
    await f.execute();
    assertNoPrivilegedCalls(f);
  });
}

test('rejects a PR whose base moves while it is being checked', async () => {
  const f = fixture();
  f.current = structuredClone(f.pr);
  f.current.base.sha = 'd'.repeat(40);
  await f.execute();
  assertNoPrivilegedCalls(f);
});

test('fails visibly when the GitHub API or merge fails', async () => {
  const f = fixture();
  f.fail = 'comparison';
  await assert.rejects(f.execute(), /API failed/);

  const failedMerge = fixture();
  failedMerge.mergeResult = { merged: false };
  await assert.rejects(failedMerge.execute(), /did not merge/);
});

test('gates write permissions and loads automation from the trusted workflow commit', () => {
  const workflowPath = path.join(__dirname, '../workflows/dependabot-automerge.yml');
  const workflow = fs.readFileSync(workflowPath, 'utf8');
  assert.match(workflow, /permissions: \{\}/);
  assert.match(workflow, /github\.event\.workflow_run\.actor\.id == 49699333/);
  assert.match(workflow, /github\.event\.workflow_run\.head_repository\.id == github\.event\.repository\.id/);
  assert.match(workflow, /ref: \$\{\{ github\.workflow_sha \}\}/);
  assert.match(workflow, /persist-credentials: false/);
  assert.doesNotMatch(workflow, /GITHUB_OUTPUT|pull_request\.head/);
});
