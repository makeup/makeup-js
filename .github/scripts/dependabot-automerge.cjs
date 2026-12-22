'use strict';

const DEPENDABOT_ID = 49699333;
const LOCKFILE = 'package-lock.json';
const SHA_PATTERN = /^[a-f0-9]{40}$/;

function isDependabot(user) {
  return user?.id === DEPENDABOT_ID && user?.login === 'dependabot[bot]' &&
    user?.type === 'Bot';
}

function trustedPullRequest(pr, run, repository) {
  return pr.state === 'open' && !pr.draft &&
    isDependabot(pr.user) &&
    pr.head?.repo?.id === repository.id &&
    pr.base?.repo?.id === repository.id &&
    pr.base?.ref === repository.default_branch &&
    pr.head?.ref?.startsWith('dependabot/') &&
    pr.head.ref === run.head_branch &&
    pr.head.sha === run.head_sha;
}

function lockfileOnly(pr, files) {
  return pr.changed_files === 1 && files.length === 1 &&
    files[0].filename === LOCKFILE && files[0].status === 'modified' &&
    !files[0].previous_filename;
}

function bumpedPackages(title) {
  if (typeof title !== 'string' || /[\x00-\x1f\x7f]/.test(title)) return [];
  const match = /\bbump (.+)$/i.exec(title);
  if (!match) return [];

  const names = match[1].replace(/ from \S+ to \S+$/, '')
    .split(/,\s*(?:and\s+)?|\s+and\s+/);
  const validName = /^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/i;
  return names.length && names.every(name => validName.test(name)) ? names : [];
}

async function automerge({ github, context, core }) {
  const skip = reason => core.info(`Auto-merge skipped: ${reason}`);
  const run = context.payload.workflow_run;
  if (context.eventName !== 'workflow_run' || !run ||
      run.event !== 'pull_request' || run.conclusion !== 'success') {
    return skip('a successful pull request CI run is required.');
  }

  // The job-level guard checks the actor ID before write permissions are
  // granted. Repeat the check here so this module fails closed on its own.
  if (!isDependabot(run.actor) || !Number.isSafeInteger(run.id) ||
      !SHA_PATTERN.test(run.head_sha || '')) {
    return skip('CI must be originally triggered by Dependabot for a valid commit.');
  }

  const repo = context.repo;
  const { data: repository } = await github.rest.repos.get(repo);
  if (run.repository?.id !== repository.id ||
      run.head_repository?.id !== repository.id ||
      !/^dependabot\//.test(run.head_branch || '')) {
    return skip('CI must come from a Dependabot branch in this repository.');
  }

  const { data: workflow } = await github.rest.actions.getWorkflow({
    ...repo, workflow_id: 'tests.yml',
  });
  if (run.workflow_id !== workflow.id ||
      workflow.path !== '.github/workflows/tests.yml') {
    return skip('unexpected CI workflow.');
  }

  let candidates = run.pull_requests;
  if (!Array.isArray(candidates)) {
    throw new Error('Missing CI pull request metadata.');
  }
  if (!candidates.length) {
    candidates = await github.paginate(github.rest.pulls.list, {
      ...repo,
      state: 'open',
      base: repository.default_branch,
      head: `${repo.owner}:${run.head_branch}`,
      per_page: 100,
    });
  }

  const trusted = [];
  for (const candidate of candidates) {
    if (!Number.isSafeInteger(candidate.number) || candidate.number <= 0) {
      throw new Error('Invalid pull request number.');
    }
    const { data: pr } = await github.rest.pulls.get({
      ...repo, pull_number: candidate.number,
    });
    if (trustedPullRequest(pr, run, repository)) trusted.push(pr);
  }
  if (trusted.length !== 1) {
    return skip('expected exactly one verified Dependabot PR.');
  }

  const pr = trusted[0];
  const params = { ...repo, pull_number: pr.number };
  const baseSha = pr.base.sha;
  if (!SHA_PATTERN.test(baseSha || '')) return skip('invalid base commit.');

  // Compare immutable base and head SHAs. Missing or truncated commit data
  // fails closed; only small, fully verified Dependabot updates are eligible.
  const { data: comparison } = await github.rest.repos.compareCommitsWithBasehead({
    ...repo,
    basehead: `${baseSha}...${run.head_sha}`,
    page: 1,
    per_page: 100,
  });
  if (comparison.base_commit?.sha !== baseSha ||
      comparison.head_commit?.sha !== run.head_sha ||
      comparison.merge_base_commit?.sha !== baseSha ||
      comparison.status !== 'ahead') {
    return skip('the immutable base and head comparison is not a simple advance.');
  }

  const files = comparison.files;
  if (!Array.isArray(files)) throw new Error('Missing immutable comparison file data.');
  if (!lockfileOnly(pr, files)) {
    return skip('the diff must only modify the existing root package-lock.json.');
  }

  const commits = comparison.commits;
  if (!Array.isArray(commits) || commits.length === 0 ||
      comparison.total_commits !== commits.length ||
      comparison.ahead_by !== commits.length ||
      commits.at(-1)?.sha !== run.head_sha) {
    return skip('incomplete Dependabot commit comparison.');
  }
  if (!commits.every(commit => isDependabot(commit?.author) &&
      commit.committer?.login === 'web-flow' &&
      commit.commit?.verification?.verified === true)) {
    return skip('all compared commits must be verified Dependabot commits.');
  }

  const packages = bumpedPackages(pr.title);
  if (!packages.length) return skip('unrecognized dependency update title.');

  const alerts = await github.paginate(github.rest.dependabot.listAlertsForRepo, {
    ...repo, state: 'open', per_page: 100,
  });
  if (!alerts.some(alert => alert.state === 'open' &&
      alert.dependency?.manifest_path === LOCKFILE &&
      packages.includes(alert.dependency?.package?.name))) {
    return skip('no matching open security alert for package-lock.json.');
  }

  const { data: current } = await github.rest.pulls.get(params);
  if (!trustedPullRequest(current, run, repository) ||
      current.base.sha !== baseSha || current.changed_files !== 1 ||
      current.title !== pr.title) {
    return skip('the PR changed while it was being checked.');
  }

  await github.rest.pulls.createReview({
    ...params,
    commit_id: run.head_sha,
    event: 'APPROVE',
    body: 'Auto-approving: verified Dependabot security update, package-lock.json only.',
  });
  const { data: result } = await github.rest.pulls.merge({
    ...params,
    sha: run.head_sha,
    merge_method: 'squash',
  });
  if (!result.merged) throw new Error('GitHub did not merge the verified PR.');
  core.info(`Merged verified Dependabot PR #${pr.number}.`);
}

module.exports = { automerge, bumpedPackages, isDependabot, lockfileOnly, trustedPullRequest };
