# mariners-apps

Apps that automate team tasks for FRC team Mariners 8223. The repo is public so other teams can benefit from them too.

## Apps

| App | What it does | Development branch |
| --- | --- | --- |
| [log-checker](apps/log-checker/) | Finds odd things in AdvantageKit and Driver Station logs | log-checker |

## How this repo works

- `main` holds the stable version of every app.
- Each app lives in its own folder: `apps/<app-name>/`.
- Each app has one long-lived development branch, named `<app-name>`.

### Start a new app

1. Create the app's branch from `main`:

   ```bash
   git switch main
   git pull
   git switch -c <app-name>
   git push -u origin <app-name>
   ```

2. Build the app in `apps/<app-name>/`, with its own `README.md` explaining how to install, run and test it.
3. Add the app to the table above, on the same branch. It will show up on `main` with the first stable release.

### Release a stable version

1. Test the app on its development branch.
2. Merge the latest `main` into the app's branch and fix any conflicts.
3. Open a pull request from `<app-name>` into `main`.
4. Merge it with **Create a merge commit**, not squash or rebase. The branch is reused, and squashing causes conflicts in the next release.
5. Keep the branch for further development.

AI agents working here should follow [AGENTS.md](AGENTS.md).
