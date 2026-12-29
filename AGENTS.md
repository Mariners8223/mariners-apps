# Instructions for AI agents

This repo holds apps that automate team tasks for FRC team Mariners 8223. See [README.md](README.md) for the app list and the full workflow.

## Rules

- `main` is stable only. Do not commit app work to it directly.
- Work on the app's own development branch, named `<app-name>`. If it does not exist, create it from the latest `main`.
- Keep each app inside `apps/<app-name>/`. On an app's branch, change only that folder and the app's row in the root `README.md`, unless asked otherwise.
- Release through a pull request from `<app-name>` into `main`, and only when a team member asks for it. Use a merge commit, not squash or rebase, and do not delete the branch afterwards.
- This repo is public. Never commit passwords, API keys, tokens or personal information about team members.

## Before you start

1. Check which branch you are on. A fresh clone starts on `main`.
2. Read `apps/<app-name>/README.md` for how to install, run and test that app. Each app may use a different language or tools.

## Before you finish

- Run the app's tests, if it has any, and report the result honestly.
- Update the app's `README.md` if the way to install, run or test it changed.
