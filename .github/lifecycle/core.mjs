// Lifecycle rules. All GitHub access goes through the injected `gh` objects,
// so every rule here can be tested without a network.
//
// Each issue has one status comment written by the lifecycle bot. The hidden
// marker at its start is the authoritative state; labels and the board are
// copies of it, so editing them by hand cannot approve anything.
//
// Notifications: editing the status comment notifies nobody. A new comment is
// posted only when no person's own comment would reach whoever has to act.

const MARKER = /^<!-- lifecycle:(\{[^\n]*\}) -->/;
const APPROVAL_LABELS = ['approval:pending', 'approval:approved', 'approval:needs-info', 'approval:rejected'];
const MANAGED_LABELS = [...APPROVAL_LABELS, 'verified'];
const COMMANDS = ['approve', 'reject', 'needs-info', 'start', 'blocked', 'unblock', 'verify', 'verifier'];

const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const includes = (list, name) => list.some((item) => same(item, name));
const mention = (logins, except) =>
  [...new Set(logins.filter((l) => l && !(except && same(l, except))))].map((l) => `@${l}`).join(' ');

// User text is copied into the status comment. It must not forge a marker or
// mention anyone.
const excerpt = (text) => {
  const flat = text.replace(/\s+/g, ' ').replace(/<!--/g, '&lt;!--').replace(/@/g, '@\u200b').trim();
  return flat.length > 200 ? `${flat.slice(0, 200)}...` : flat;
};

async function findStatus(gh, number, botLogin) {
  const comments = await gh.listComments(number);
  for (let i = comments.length - 1; i >= 0; i -= 1) {
    if (!same(comments[i].user.login, botLogin)) continue;
    const match = MARKER.exec(comments[i].body);
    if (match) return { id: comments[i].id, body: comments[i].body, state: JSON.parse(match[1]) };
  }
  return null;
}

export async function readState(gh, number, botLogin) {
  return (await findStatus(gh, number, botLogin))?.state ?? null;
}

const NEXT = {
  'needs-review': 'a reviewer replies `/approve`, `/reject <reason>` or `/needs-info <question>`.',
  approved: 'the assignee replies `/start`.',
  'in-progress': 'open a pull request, or reply `/blocked <reason>`.',
  blocked: 'reply `/unblock` when work can continue.',
  'in-review': 'review and merge the pull request.',
  'ready-for-verification': 'the verifier tests it, then replies `/verify pass` or `/verify fail <details>`.',
  'verification-failed': 'the assignee replies `/start`.',
  done: 'nothing. Verified and closed.',
  rejected: 'nothing. Closed without work.',
};
const HISTORY = '\n\n**History**\n';

// Create or silently edit the status comment.
async function record(ctx, issue, state, line, intro) {
  const { gh, config, botLogin } = ctx;
  const status = await findStatus(gh, issue.number, botLogin);
  const earlier = status?.body.split(HISTORY)[1]?.split('\n') ?? [];
  const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const history = [...earlier, `- ${stamp} UTC: ${line}`].slice(-40).join('\n');
  const body =
    `<!-- lifecycle:${JSON.stringify(state)} -->\n` +
    `**Status: ${config.statusNames[state.stage] ?? 'Rejected'}**\n\n` +
    `Next: ${NEXT[state.stage]}` +
    (intro ? `\n\n${intro}` : '') +
    HISTORY + history;
  if (status) await gh.updateComment(status.id, body);
  else await gh.comment(issue.number, body);
  return Boolean(status);
}

function approvalLabels(state) {
  if (state.stage === 'needs-review') return [state.needsInfo ? 'approval:needs-info' : 'approval:pending'];
  if (state.stage === 'rejected') return ['approval:rejected'];
  return state.stage === 'done' ? ['approval:approved', 'verified'] : ['approval:approved'];
}

// Make labels and the board match the state.
export async function project(gh, issue, state) {
  const wanted = approvalLabels(state);
  const current = issue.labels.map((l) => l.name);
  for (const label of MANAGED_LABELS) {
    if (current.includes(label) && !wanted.includes(label)) await gh.removeLabel(issue.number, label);
  }
  const missing = wanted.filter((label) => !current.includes(label));
  if (missing.length) await gh.addLabels(issue.number, missing);
  // Rejected issues leave the board; "Done" would read as delivered work.
  await gh.setStatus(issue, state.stage === 'rejected' ? null : state.stage);
}

// The status comment is written first: it is the record. If a later call fails,
// the daily reconcile repairs labels and board from it.
// `ping` is a new comment, and so a notification; leave it out to stay quiet.
async function transition(ctx, issue, state, line, ping) {
  const { gh } = ctx;
  await record(ctx, issue, state, line);
  if (ping) await gh.comment(issue.number, ping);
  if (state.stage === 'done') await gh.updateIssue(issue.number, { state: 'closed', state_reason: 'completed' });
  else if (state.stage === 'rejected') await gh.updateIssue(issue.number, { state: 'closed', state_reason: 'not_planned' });
  else if (issue.state === 'closed') await gh.updateIssue(issue.number, { state: 'open' });
  await project(gh, issue, state);
}

const assigneesOf = (issue) => issue.assignees.map((a) => a.login);
const verifierOf = (issue, state) => state.verifier || issue.user.login;

export async function intake(ctx, issue) {
  const { gh, config } = ctx;
  const author = issue.user.login;
  const others = config.reviewers.filter((r) => !same(r, author));
  const ask = `Reviewers ${mention(others)}: please review this issue from \`${author}\`.`;
  const state = { stage: 'needs-review' };
  // A new status comment notifies by itself; an edited one needs a ping.
  const existed = await record(ctx, issue, state, `raised by \`${author}\``, ask);
  if (existed) await gh.comment(issue.number, ask);
  await project(gh, issue, state);
}

export function parseCommand(body) {
  const [first, ...rest] = (body || '').replace(/\r/g, '').split('\n');
  const match = /^\/([a-z-]+)(?:[ \t]+(.*))?$/.exec(first.trim());
  if (!match || !COMMANDS.includes(match[1])) return null;
  let args = (match[2] || '').trim();
  let verdict;
  if (match[1] === 'verify') {
    const [word = '', ...words] = args.split(/\s+/);
    verdict = word.toLowerCase();
    args = words.join(' ');
  }
  return { name: match[1], verdict, text: [args, ...rest].join('\n').trim() };
}

export async function runCommand(ctx, issue, actor, body, commentId) {
  const { gh, config, botLogin } = ctx;
  const command = parseCommand(body);
  if (!command) return 'not-a-command';

  const stored = await readState(gh, issue.number, botLogin);
  // A command must never revive an old issue closed before the lifecycle.
  if (!stored && issue.state === 'closed') return 'ignored';
  // Issues that predate the lifecycle have no state yet.
  const state = stored || { stage: 'needs-review' };
  const { name, verdict, text } = command;
  const isReviewer = includes(config.reviewers, actor);
  const isAssignee = includes(assigneesOf(issue), actor);
  const author = issue.user.login;

  const react = async (content) => {
    if (commentId) await gh.react(commentId, content);
  };
  // Refusals are shown as a thumbs-down plus a line in the status comment.
  const refuse = async (why) => {
    await react('-1');
    await record(ctx, issue, state, `\`/${name}\` by \`${actor}\` was not applied: ${why}`);
    return 'refused';
  };
  const requireStage = (...stages) => (stages.includes(state.stage) ? null : `the issue is in stage \`${state.stage}\`.`);
  const move = async (next, line, ping) => {
    await react('+1');
    await transition(ctx, issue, next, line + (text ? `: ${excerpt(text)}` : ''), ping);
    return next.stage;
  };

  if (['approve', 'reject', 'needs-info', 'verifier'].includes(name) && !isReviewer) {
    return refuse('only a reviewer can do this.');
  }

  if (name === 'approve') {
    const wrong = requireStage('needs-review');
    if (wrong) return refuse(wrong);
    if (same(actor, author)) return refuse('you raised this issue, so another reviewer has to approve it.');
    return move({ stage: 'approved' }, `approved by \`${actor}\``);
  }

  if (name === 'reject') {
    if (['done', 'rejected'].includes(state.stage)) return refuse(`the issue is already \`${state.stage}\`.`);
    if (!text) return refuse('give a reason: `/reject <reason>`.');
    return move({ stage: 'rejected' }, `rejected by \`${actor}\``);
  }

  if (name === 'needs-info') {
    const wrong = requireStage('needs-review');
    if (wrong) return refuse(wrong);
    if (!text) return refuse('say what is missing: `/needs-info <question>`.');
    return move({ stage: 'needs-review', needsInfo: true }, `information requested by \`${actor}\``);
  }

  if (name === 'verifier') {
    if (['done', 'rejected'].includes(state.stage)) return refuse(`the issue is already \`${state.stage}\`.`);
    const login = text.replace(/^@/, '').split(/\s/)[0];
    if (!login || !(await gh.canBeAssigned(login))) return refuse('name someone with access: `/verifier @user`.');
    // The new verifier may not be subscribed, so this one is announced.
    return move({ ...state, verifier: login }, `verifier set by \`${actor}\``, `@${login} you will verify this issue.`);
  }

  if (['start', 'blocked', 'unblock'].includes(name) && !isReviewer && !isAssignee) {
    return refuse('only an assignee or a reviewer can do this.');
  }

  if (name === 'start') {
    const wrong = requireStage('approved', 'verification-failed');
    if (wrong) return refuse(state.stage === 'needs-review' ? 'the issue is not approved yet.' : wrong);
    return move({ ...state, stage: 'in-progress' }, `started by \`${actor}\``);
  }

  if (name === 'blocked') {
    const wrong = requireStage('approved', 'in-progress', 'in-review', 'verification-failed');
    if (wrong) return refuse(wrong);
    if (!text) return refuse('say what is blocking: `/blocked <reason>`.');
    return move({ ...state, stage: 'blocked', blockedFrom: state.stage }, `blocked, reported by \`${actor}\``);
  }

  if (name === 'unblock') {
    const wrong = requireStage('blocked');
    if (wrong) return refuse(wrong);
    const { blockedFrom, ...rest } = state;
    return move({ ...rest, stage: blockedFrom || 'approved' }, `unblocked by \`${actor}\``);
  }

  // name === 'verify'
  const verifier = verifierOf(issue, state);
  if (!same(actor, verifier)) return refuse(`only \`${verifier}\` can verify it. A reviewer can change that with \`/verifier @user\`.`);
  const wrong = requireStage('ready-for-verification');
  if (wrong) return refuse(wrong);
  if (verdict === 'pass') return move({ ...state, stage: 'done' }, `verified by \`${actor}\``);
  if (verdict === 'fail') {
    if (!text) return refuse('describe what failed: `/verify fail <details>`.');
    return move({ ...state, stage: 'verification-failed' }, `verification failed, reported by \`${actor}\``);
  }
  return refuse('use `/verify pass` or `/verify fail <details>`.');
}

// Someone other than the bot closed the issue.
export async function onClosed(ctx, issue, actor) {
  const { gh, config, botLogin } = ctx;
  const state = await readState(gh, issue.number, botLogin);
  if (!state || ['done', 'rejected'].includes(state.stage)) return 'ignored';
  if (includes(config.reviewers, actor) && ['not_planned', 'duplicate'].includes(issue.state_reason)) {
    await record(ctx, issue, { stage: 'rejected' }, `closed as ${issue.state_reason.replace('_', ' ')} by \`${actor}\``);
    await project(gh, issue, { stage: 'rejected' });
    return 'rejected';
  }
  // The status comment is left alone: a merge can close an issue while the PR job is moving it
  // to verification, and this must not overwrite that state.
  await gh.updateIssue(issue.number, { state: 'open' });
  await gh.comment(
    issue.number,
    `Reopened: an issue is closed only after \`/verify pass\`. A reviewer can use \`/reject <reason>\` to cancel it. (Closed by \`${actor}\`.)`,
  );
  // Read again: a PR job may have moved the issue in the meantime.
  const latest = await readState(gh, issue.number, botLogin);
  await gh.setStatus(issue, latest.stage);
  return 'reopened';
}

// Someone other than the bot reopened the issue.
export async function onReopened(ctx, issue, actor) {
  const { gh, botLogin } = ctx;
  const state = await readState(gh, issue.number, botLogin);
  if (!state || state.stage === 'rejected') {
    await intake(ctx, issue);
    return 'needs-review';
  }
  if (state.stage === 'done') {
    await transition(ctx, { ...issue, state: 'open' }, { ...state, stage: 'verification-failed' },
      `reopened by \`${actor}\` after verification`);
    return 'verification-failed';
  }
  await project(gh, issue, state);
  return state.stage;
}

export async function onLabelChange(ctx, issue, label) {
  if (!MANAGED_LABELS.includes(label)) return 'ignored';
  const state = await readState(ctx.gh, issue.number, ctx.botLogin);
  if (!state) return 'ignored';
  await project(ctx.gh, issue, state);
  return 'resynced';
}

export async function reconcile(ctx) {
  const untracked = [];
  // Safety net: a merge whose event never arrived (e.g. "[skip ci]").
  for (const issue of await ctx.gh.listOpenIssues()) {
    const state = await readState(ctx.gh, issue.number, ctx.botLogin);
    if (state?.stage !== 'in-review' || !state.pr) continue;
    const pr = await ctx.codeGh.getPr(state.pr);
    if (pr?.merged) await syncPr(ctx, pr);
  }
  for (const issue of await ctx.gh.listOpenIssues()) {
    const state = await readState(ctx.gh, issue.number, ctx.botLogin);
    if (state) await project(ctx.gh, issue, state);
    else untracked.push(issue.number);
  }
  return untracked;
}

// One-off: give issues that already exist a starting state.
export async function migrate(ctx, { apply }) {
  const plan = [];
  for (const issue of await ctx.gh.listOpenIssues()) {
    if (await readState(ctx.gh, issue.number, ctx.botLogin)) continue;
    let stage = 'needs-review';
    if (issue.assignees.length) {
      const current = await ctx.gh.getStatus(issue);
      stage = current && same(current, 'In progress') ? 'in-progress' : 'approved';
    }
    plan.push({ number: issue.number, stage });
    // No mentions, to avoid a burst of notifications.
    if (apply) await transition(ctx, issue, { stage }, 'added to the lifecycle');
  }
  return plan;
}

// ---- Pull requests -------------------------------------------------------

export function parseRefs(text, config) {
  const task = `${config.org}/${config.taskRepo}`;
  const code = `${config.org}/${config.codeRepo}`;
  const pattern = new RegExp(
    `\\b(refs?|part of|close[sd]?|fix(?:es|ed)?|resolve[sd]?)\\b[ \\t]*:?[ \\t]*(?:(?:https://github\\.com/)?(${task}|${code})(?:#|/issues/)|#)(\\d+)`,
    'gi',
  );
  return [...(text || '').matchAll(pattern)].map((match) => {
    const word = match[1].toLowerCase();
    return {
      repo: match[2] && same(match[2], task) ? 'task' : 'code',
      number: Number(match[3]),
      closing: /^(close|fix|resolve)/.test(word),
      partial: word === 'part of',
    };
  });
}

// Returns a list of problems. Messages are printed in public logs, so they
// carry issue numbers only, never titles or text from the private repo.
export async function checkPr(ctx, pr) {
  const { gh, codeGh, config, botLogin } = ctx;
  if (pr.labels.some((l) => l.name === 'no-issue')) return [];
  const refs = parseRefs(`${pr.title}\n${pr.body || ''}`, config);
  const commitRefs = (await codeGh.listPrCommits(pr.number)).flatMap((c) => parseRefs(c.commit.message, config));
  const problems = [];

  for (const ref of [...refs, ...commitRefs]) {
    if (ref.repo === 'task' && ref.closing) {
      problems.push(`Task issue #${ref.number}: replace "Fixes/Closes/Resolves" with "Refs" (in the description and commit messages). Merging must not close it.`);
    }
  }
  if (!refs.length) {
    problems.push(`Reference the issue in the description, e.g. "Refs ${config.org}/${config.taskRepo}#12". Small chores: ask a maintainer for the "no-issue" label.`);
  }
  const hasTaskRef = refs.some((ref) => ref.repo === 'task');
  for (const ref of refs) {
    if (ref.repo === 'task') {
      const state = await readState(gh, ref.number, botLogin);
      if (!state || ['needs-review', 'rejected'].includes(state.stage)) {
        problems.push(`Task issue #${ref.number} is not approved.`);
      } else if (state.stage === 'done') {
        problems.push(`Task issue #${ref.number} is already verified. Reopen it first.`);
      }
    } else if (!hasTaskRef) {
      const issue = await codeGh.getIssue(ref.number);
      if (!issue || issue.pull_request || issue.state !== 'open' || issue.created_at >= config.legacyCutoff) {
        problems.push(`#${ref.number} is not an open legacy issue here. New issues belong in ${config.taskRepo}.`);
      }
    }
  }
  return [...new Set(problems)];
}

// Handle a finished "signal" run. The run title comes from the pull request's
// own copy of the signal workflow, so it is only a hint: the PR is read from
// the API and must be at the commit that run was for.
export async function handlePr(ctx, run) {
  const match = /^lifecycle-pr (\d+) ([a-z_]+)$/.exec(run.display_title || '');
  if (run.event !== 'pull_request' || !match) return { skipped: 'not a signal run' };
  const [, number, action] = match;
  const pr = await ctx.codeGh.getPr(Number(number));
  if (!pr || pr.head.sha !== run.head_sha || pr.base.ref !== 'main') return { skipped: 'PR does not match the run' };
  // Editing a closed or merged PR must not move anything.
  if (pr.state === 'closed' && action !== 'closed') return { skipped: 'PR already closed' };
  let problems = [];
  if (pr.state === 'open') {
    problems = await checkPr(ctx, pr);
    await ctx.codeGh.setCommitStatus(pr.head.sha, problems.length ? 'failure' : 'success',
      problems[0] ?? 'The linked issue is approved.');
  }
  return { number: pr.number, problems, issues: await syncPr(ctx, pr) };
}

// Move linked task issues as the PR progresses.
export async function syncPr(ctx, pr) {
  const { gh, config, botLogin } = ctx;
  const link = `${config.org}/${config.codeRepo}#${pr.number}`;
  const results = [];
  const done = new Set();

  for (const ref of parseRefs(`${pr.title}\n${pr.body || ''}`, config)) {
    if (ref.repo !== 'task' || done.has(ref.number)) continue;
    done.add(ref.number);
    const state = await readState(gh, ref.number, botLogin);
    if (!state || ['needs-review', 'rejected', 'done'].includes(state.stage)) {
      // A merge that got past the check is reported, and never advances the issue.
      if (pr.merged && state?.stage !== 'done') {
        const issue = await gh.getIssue(ref.number);
        await gh.comment(issue.number, `${mention(config.reviewers)} ${link} was merged, but this issue is not approved.`);
      }
      results.push({ number: ref.number, stage: 'unchanged' });
      continue;
    }
    const issue = await gh.getIssue(ref.number);
    let next = null;
    let line = '';
    let ping = '';

    if (pr.merged) {
      if (ref.partial) {
        next = { ...state, stage: 'in-progress', pr: pr.number };
        line = `part of the work merged in ${link}`;
      } else if (state.stage !== 'ready-for-verification' || state.pr !== pr.number) {
        const { blockedFrom, ...rest } = state;
        next = { ...rest, stage: 'ready-for-verification', pr: pr.number };
        line = `${link} merged`;
        // Nobody commented here, so the verifier has to be told.
        ping = `@${verifierOf(issue, state)} ${link} was merged. Test it once it is deployed, then reply ` +
          '`/verify pass` or `/verify fail <details>`. A screenshot helps.';
      }
    } else if (pr.state === 'closed') {
      if (state.stage === 'in-review' && state.pr === pr.number) {
        next = { ...state, stage: 'in-progress' };
        line = `${link} closed without merging`;
      }
    } else if (['approved', 'in-progress', 'verification-failed'].includes(state.stage)) {
      const stage = pr.draft ? 'in-progress' : 'in-review';
      if (state.stage !== stage || state.pr !== pr.number) {
        next = { ...state, stage, pr: pr.number };
        line = pr.draft ? `draft ${link} opened` : `${link} is in review`;
      }
    } else if (state.stage === 'in-review' && pr.draft && state.pr === pr.number) {
      next = { ...state, stage: 'in-progress' };
      line = `${link} went back to draft`;
    }

    if (next) await transition(ctx, issue, next, line, ping);
    results.push({ number: ref.number, stage: next ? next.stage : 'unchanged' });
  }
  return results;
}
