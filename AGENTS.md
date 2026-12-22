# review-bot

review-bot is a self-hosted GitHub App that reviews one person's pull requests with free OpenRouter models. A Cloudflare Worker takes the webhook and dispatches a job to GitHub Actions in this repo, which runs the review. The bot works for one owner and a short list of trusted authors, and the owner opts in any other PR with a `/review` comment. [README.md](README.md) has the setup.

## What it must keep

### 1. Free, with nothing to run

The bot runs on the Cloudflare Worker free plan and GitHub Actions in this repo. Add no servers, databases, queues or VPS: each is one more machine to keep alive for a job that runs a few times a day. Node built-ins and the Workers runtime cover everything, so the repo has no runtime dependencies.

### 2. Names no one

This repo is public, and the repos it reviews are not. Nothing checked in names an account, a repo or a person, in code, config, commits, PR text or docs. Placeholders read `your-login` and `your-org`. Who the bot works for lives only in the `REVIEWBOT_POLICY` secret. The deploy workflow passes the owner list from it to the Worker, so an unwanted install is dropped before it costs a run.

The Actions log is public too. Run titles name a repo by its `ref`, and every log line about a job goes through the redactor in `src/log.js`.

### 3. Free models only

The pins in `reviewbot.json` are the best free models from the last weekly re-pin, and that PR merges itself once the tests pass. A run is never handed a model that is not free. The free router is the last resort and never a pin, so a review does not land on a tiny model because it was the one that answered.

### 4. Right about what it saw

- An inline comment is checked against the real diff. A comment on a line the model got wrong moves into the review body.
- The prompt says what the model has (the diff, the code around each change at head, declarations of what the diff uses, callers of what it changes, the checks) and names every gap, so a silence never reads as an all-clear. It carries today's date, because the model's knowledge is older.
- `src/verify.js` drops comments the code contradicts or that rest on a fact nobody showed.
- Nothing in the review logic is specific to one repository or language.
- Only a parsed review is published. Working notes, a classifier verdict or a truncated chain of thought is retried, and a job that never gets a review fails instead of posting one.

### 5. Approves when clean, quiet when skipped

Auto-merge repos wait on the bot, so a clean review approves. A review that could not be done properly (unchecked comments, an unseen file, an incomplete model, open earlier points) stays a comment and says why. A skipped PR gets a log line, not a comment.

## Ways to break it

1. **Changing `REVIEWBOT_POLICY` without a redeploy.** The Worker keeps the old owner list until the `Deploy worker` workflow runs again.
2. **Deploying the Worker by hand.** `wrangler deploy` leaves `DISPATCH_REPO` and `ALLOWED_REPO_OWNERS` unset, and the Worker forwards nothing. Deploy through the workflow.
3. **Running the reviewer by hand on a real PR.** It posts a real review. The `readJob` comment in `src/config.js` shows how to run it.

## Verifying

- `pnpm test` runs `scripts/lint.js` and then every suite under `test/`. The Test workflow runs both.
- Tests never touch the network. Network code takes a fake `api` or a stubbed `fetch`.

## Pull requests

- Branch and PR for every change. Use a conventional commit title and fill in [.github/pull_request_template.md](.github/pull_request_template.md).
- The bot reviews this repo's PRs as the App's bot user. Branch protection waits on the `test` job.

## Documentation

- The code is the documentation. A reason the code cannot show goes in a short comment beside it.
- [docs/glossary.md](docs/glossary.md) defines the shared terms. It is not a feature index.
- `README.md` is for people setting the bot up: install, config, deploy and how to make a change.
- Do not commit plans or scratch notes. Track open work in issues.

## Where code lives

- `worker/` the Cloudflare Worker relay, deployed by `deploy-worker.yml`.
- `src/review.js` the entry point `review.yml` runs. `src/reply.js` answers replies on review threads. `src/refresh-models.js` is the weekly re-pin. The rest of `src/` is one concern per file, named for it.
- `test/` `node --test` suites.
- `scripts/setup.sh` the setup wizard, kept because setup repeats on a fresh account. `scripts/lint.js` checks the repo rules a machine can check.
