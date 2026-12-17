import { askJev, exitIfNoKey, sh } from './jev.mjs';

const PROTECTED = new Set(['main', 'master', 'scripts']);
const DAY_MS = 86_400_000;
const RECENT_DAYS = 7;
const IN_PROGRESS_THRESHOLD = 0.5;
const isApply = process.argv.includes('--apply');
const isNoFetch = process.argv.includes('--no-fetch');
const cwd = sh('git', ['rev-parse', '--show-toplevel']) ?? process.cwd();
const git = (args, options = {}) => sh('git', args, { cwd, timeoutMs: 20_000, ...options });

const readWorktrees = () =>
  (git(['worktree', 'list', '--porcelain']) || '')
    .split('\n\n')
    .map((block) => {
      const path = block.match(/^worktree (.+)$/m)?.[1];
      const branch = block.match(/^branch refs\/heads\/(.+)$/m)?.[1];
      if (!path || !branch) return null;
      const dirtyFiles = (sh('git', ['status', '--porcelain'], { cwd: path, timeoutMs: 20_000 }) || '').split('\n').filter(Boolean).length;
      return { path, branch, dirtyFiles };
    })
    .filter(Boolean);

const readPullRequests = () => {
  const json = sh('gh', ['pr', 'list', '--state', 'all', '--limit', '300', '--json', 'headRefName,state,number,isDraft,mergedAt,closedAt,updatedAt,author'], { cwd, timeoutMs: 30_000 });
  const byBranch = new Map();
  for (const pr of JSON.parse(json || '[]')) {
    const existing = byBranch.get(pr.headRefName);
    if (!existing || pr.updatedAt > existing.updatedAt) byBranch.set(pr.headRefName, pr);
  }
  return byBranch;
};

const readBranches = () => {
  const me = sh('gh', ['api', 'user', '--jq', '.login'], { timeoutMs: 8000 });
  const worktrees = readWorktrees();
  const prs = readPullRequests();
  const current = git(['branch', '--show-current']);
  const myEmail = git(['config', 'user.email']);
  const rows = (git(['for-each-ref', '--format=%(refname:short)|%(committerdate:unix)|%(upstream:short)|%(upstream:track)|%(authorname)|%(authoremail)', 'refs/heads']) || '').split('\n').filter(Boolean);
  return rows.map((row) => {
    const [name, committedAt, upstream, track, lastAuthor, lastAuthorEmail] = row.split('|');
    const pr = prs.get(name) ?? null;
    const isUpstreamGone = track === '[gone]';
    const hasUpstream = Boolean(upstream) && !isUpstreamGone;
    const unpushedCommits = hasUpstream ? Number(git(['rev-list', '--count', `${upstream}..${name}`]) ?? 0) : null;
    const commitsComparedWithMain = git(['cherry', 'main', name]);
    const commitsNotOnMain = commitsComparedWithMain === null
      ? null
      : commitsComparedWithMain.split('\n').filter((line) => line.startsWith('+')).length;
    return {
      name,
      ageDays: Math.floor((Date.now() - Number(committedAt) * 1000) / DAY_MS),
      isCurrent: name === current,
      hasUpstream,
      isUpstreamGone,
      unpushedCommits,
      commitsNotOnMain,
      lastAuthor,
      isLastCommitMine: Boolean(myEmail) && lastAuthorEmail === `<${myEmail}>`,
      worktree: worktrees.find((worktree) => worktree.branch === name) ?? null,
      pr: pr ? { number: pr.number, state: pr.state, isDraft: pr.isDraft, author: pr.author?.login, isMine: pr.author?.login === me, daysSinceUpdate: Math.floor((Date.now() - Date.parse(pr.updatedAt)) / DAY_MS) } : null,
    };
  });
};

const decideByRules = (branch) => {
  if (PROTECTED.has(branch.name) || branch.isCurrent) return { verdict: 'keep', reason: branch.isCurrent ? 'checked out here' : 'protected' };
  if (branch.worktree?.dirtyFiles) return { verdict: 'ask', reason: `worktree has ${branch.worktree.dirtyFiles} uncommitted files` };
  if (branch.pr?.state === 'OPEN') return { verdict: 'keep', reason: `PR #${branch.pr.number} open${branch.pr.isDraft ? ' (draft)' : ''}` };
  if (branch.unpushedCommits > 0) return { verdict: 'keep', reason: `${branch.unpushedCommits} unpushed commits` };
  if (branch.commitsNotOnMain === 0) return { verdict: 'safe', reason: 'no commits beyond main' };
  if (branch.pr && !branch.pr.isMine) return { verdict: 'ask', reason: `checkout of PR #${branch.pr.number} by ${branch.pr.author}` };
  if (branch.pr) return { verdict: 'ask', reason: `PR #${branch.pr.number} ${branch.pr.state.toLowerCase()}` };
  if (!branch.isLastCommitMine) return { verdict: 'ask', reason: `last commit by ${branch.lastAuthor}` };
  if (branch.ageDays < RECENT_DAYS) return { verdict: 'keep', reason: `your commit ${branch.ageDays}d ago, no PR yet` };
  return null;
};

const askIsInProgressName = async (branches) => {
  if (!branches.length) return new Map();
  const answers = await askJev({
    state: { branchNames: branches.map((branch) => branch.name) },
    questions: Object.fromEntries(
      branches.map((_, index) => [
        `in_progress_${index}`,
        {
          type: 'noul',
          instructions: `Does the git branch name \`branchNames[${index}]\` read like a feature or fix still in progress?`,
          criteria: {
            true: 'Names a feature, fix, or ticket, such as mz-invoice-retry or mz-eng-1234-pay-rates.',
            false: 'Names a throwaway, such as a test, experiment, backup, tmp, scratch, or old copy.',
          },
        },
      ]),
    ),
    timeoutMs: 15_000,
  });
  return new Map(branches.map((branch, index) => [branch.name, answers[`in_progress_${index}`]?.noul ?? null]));
};

const describe = (branch) =>
  [
    branch.name,
    `${branch.ageDays}d`,
    branch.pr ? `PR #${branch.pr.number} ${branch.pr.state.toLowerCase()}${branch.pr.isMine ? '' : ` by ${branch.pr.author}`}` : 'no PR',
    branch.worktree ? `worktree ${branch.worktree.path.replace(process.env.HOME, '~')}` : '',
  ]
    .filter(Boolean)
    .join(' | ');

const deleteBranch = (branch) => {
  if (branch.worktree) {
    const removed = git(['worktree', 'remove', branch.worktree.path]);
    if (removed === null) return `failed to remove worktree ${branch.worktree.path}`;
  }
  return git(['branch', '-D', branch.name]) === null ? 'failed to delete branch' : 'deleted';
};

const main = async () => {
  exitIfNoKey();
  if (!isNoFetch) git(['fetch', '--prune', '--quiet'], { timeoutMs: 60_000 });
  const branches = readBranches();
  const decisions = new Map();
  const undecided = [];
  for (const branch of branches) {
    const ruled = decideByRules(branch);
    if (ruled) decisions.set(branch.name, ruled);
    else undecided.push(branch);
  }
  const inProgressByName = await askIsInProgressName(undecided);
  for (const branch of undecided) {
    const inProgress = inProgressByName.get(branch.name);
    if (inProgress === null) {
      decisions.set(branch.name, { verdict: 'ask', reason: `your commit ${branch.ageDays}d ago, jev unavailable` });
      continue;
    }
    const verdict = inProgress >= IN_PROGRESS_THRESHOLD ? 'keep' : 'ask';
    decisions.set(branch.name, { verdict, reason: `your commit ${branch.ageDays}d ago, jev in-progress name ${inProgress.toFixed(2)}` });
  }

  const groups = { safe: [], ask: [], keep: [] };
  for (const branch of branches) groups[decisions.get(branch.name).verdict].push(branch);

  for (const verdict of ['safe', 'ask', 'keep']) {
    if (!groups[verdict].length) continue;
    console.log(`\n${verdict.toUpperCase()} (${groups[verdict].length})`);
    for (const branch of groups[verdict]) {
      const outcome = verdict === 'safe' && isApply ? ` -> ${deleteBranch(branch)}` : '';
      console.log(`  ${describe(branch)} | ${decisions.get(branch.name).reason}${outcome}`);
    }
  }
  if (!isApply && groups.safe.length) console.log('\nDry run. Re-run with --apply to delete the SAFE group and their clean worktrees.');
};

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
