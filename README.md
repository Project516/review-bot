# review-bot

A GitHub App that reviews pull requests with free OpenRouter models. It
reviews only repos under accounts you list, only PRs from authors you list, and
any other PR when the owner comments `/review`. It runs on a free Cloudflare
Worker and GitHub Actions, with no server.

Nothing in this repo names the accounts, repos or people it works for. That list
is one Actions secret, and the logs name nothing either.

## What it does on a PR

- Reads the diff, the code around each change at the head commit, and the CI
  results, and posts one review with inline comments.
- Checks each comment against the code before posting, and drops claims the
  repo contradicts or that rest on facts it was not shown. The review lists the
  dropped ones, folded, with the reason for each.
- Approves when nothing needs fixing, so repos that auto-merge can use it as the
  gate. It requests changes only for a defect that survived the check.
- Answers replies on its threads, and lifts its own request for changes, or a
  comment held back by open threads, once every thread is settled.
- Sets a `review-bot` commit status on the head it reviews: pending while it
  runs, success once the review is posted or not needed, failure when the run
  fails or times out. The description says which, and the link opens the run.
  A skipped PR gets no status. `gh pr checks` shows it. An App made before the
  status needs Commit statuses Read and write in its settings, then each
  install accepts the new permission. Until then reviews run without it.
- Leaves a short note with a link to the run on a thread whose reply run failed.

```
webhook -> Cloudflare Worker -> repository_dispatch -> Actions in this repo -> OpenRouter -> review
```

## Add it to a repo

1. Fork this repo and run `scripts/setup.sh`. It walks through the OpenRouter
   key, Cloudflare token, webhook secret, dispatch token, Worker deploy, and App
   creation and install, and sets each GitHub secret as it goes.
2. List who it works for in the `REVIEWBOT_POLICY` secret:
   `{"owner": "your-login", "allowed_repo_owners": ["your-login", "your-org"], "allowed_authors": ["your-login"]}`.
   Then run the `Deploy worker` workflow, which hands the owner list to the
   Worker. With the secret unset, nothing is reviewed.
3. Install the App on the repo. The dispatch token expires after a year, and the
   Worker answers 502 until it is replaced.

## Config

`reviewbot.json`, for settings that name no one:

| key | meaning |
| --- | --- |
| `models` | OpenRouter ids, tried in order. The weekly `chore: refresh model pins` PR re-picks them |
| `model_selection` | re-pin thresholds, `excluded_ids`, and the `fallback` router tried last |
| `post_verdicts` | `false` posts every review as a plain comment |
| `verify` | `false` skips the check on comments before they are posted |
| `max_diff_chars`, `max_facts_chars`, `max_verify_chars` | budgets for what the model is sent |
| `max_output_tokens` | room for one answer, enough for a reasoning model's thinking |
| `ignore_paths` | exact names, `*.suffix`, or `dir/` prefixes to skip |
| `sync_branch_prefixes` | branch prefixes of upstream sync PRs. A merge-commit head on one is reviewed only where it differs from the upstream parent |

The weekly re-pin ranks models by the [Artificial Analysis](https://artificialanalysis.ai/)
Intelligence Index that OpenRouter carries. To fill in scores OpenRouter is
missing, set the optional `AA_API_KEY` secret to a free Artificial Analysis key.

## Deploy

The `Deploy worker` workflow deploys the Worker on each push to `master` that
touches `worker/`. Run it by hand after you change `REVIEWBOT_POLICY`. The
reviewer itself needs no deploy: the `Review` workflow runs the code on
`master`.

## Make a change

1. Branch off `master`.
2. Run `pnpm test`. It runs the repo lint and every test, and CI runs the same.
3. Open a PR and fill in the template. The bot reviews it.

To run the reviewer by hand against one PR, see the `readJob` comment in
`src/config.js`. It posts a real review. [AGENTS.md](AGENTS.md) has the design
rules and [docs/glossary.md](docs/glossary.md) the terms.

AGPL-3.0-only, see `LICENSE`.
