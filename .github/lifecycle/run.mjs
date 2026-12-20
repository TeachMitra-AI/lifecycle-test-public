// Entry point for both workflows. Event data is read from the payload file, so
// no user-written text ever passes through a shell.
//
// Usage: node run.mjs <task|pr-check|pr-sync|reconcile|migrate> [--apply]
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import config from './config.mjs';
import { createClient } from './github.mjs';
import * as core from './core.mjs';

export async function dispatch(mode, event, ctx, { eventName, apply = false, log = console.log } = {}) {
  if (mode === 'task') {
    const { issue, comment, label, sender, action } = event;
    // The bot's own changes must not start another round.
    if (sender.login.toLowerCase() === ctx.botLogin.toLowerCase()) return 0;
    if (eventName === 'issue_comment') {
      if (!issue.pull_request) await core.runCommand(ctx, issue, comment.user.login, comment.body, comment.id);
    } else if (action === 'opened') await core.intake(ctx, issue);
    else if (action === 'closed') await core.onClosed(ctx, issue, sender.login);
    else if (action === 'reopened') await core.onReopened(ctx, issue, sender.login);
    else if (action === 'labeled' || action === 'unlabeled') await core.onLabelChange(ctx, issue, label.name);
    return 0;
  }
  if (mode === 'pr-check') {
    const problems = await core.checkPr(ctx, event.pull_request);
    for (const problem of problems) log(`::error::${problem}`);
    if (!problems.length) log('Linked issue check passed.');
    return problems.length ? 1 : 0;
  }
  if (mode === 'pr-sync') {
    // Editing a PR that is already closed or merged must not move anything.
    if (event.action !== 'closed' && event.pull_request.state === 'closed') return 0;
    for (const r of await core.syncPr(ctx, event.pull_request)) log(`Task issue #${r.number}: ${r.stage}`);
    return 0;
  }
  if (mode === 'reconcile') {
    const untracked = await core.reconcile(ctx);
    if (untracked.length) log(`Open issues with no lifecycle state: ${untracked.join(', ')}`);
    return 0;
  }
  if (mode === 'migrate') {
    const plan = await core.migrate(ctx, { apply });
    for (const p of plan) log(`${apply ? 'Migrated' : 'Would set'} #${p.number} -> ${p.stage}`);
    log(`${plan.length} issue(s).`);
    return 0;
  }
  throw new Error(`Unknown mode: ${mode}`);
}

async function main() {
  const [mode, ...flags] = process.argv.slice(2);
  const { GH_TOKEN: token, APP_SLUG: slug, GITHUB_EVENT_PATH: eventPath, GITHUB_EVENT_NAME: eventName } = process.env;
  if (!token || !slug) throw new Error('GH_TOKEN and APP_SLUG are required');
  const dryRun = process.env.DRY_RUN === '1';
  const event = eventPath ? JSON.parse(readFileSync(eventPath, 'utf8')) : {};
  const client = (repo) => createClient({ token, owner: config.org, repo, config, dryRun });
  const ctx = { gh: client(config.taskRepo), codeGh: client(config.codeRepo), config, botLogin: `${slug}[bot]` };
  process.exitCode = await dispatch(mode, event, ctx, { eventName, apply: flags.includes('--apply') });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
