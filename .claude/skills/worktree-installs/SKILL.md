---
name: worktree-installs
description: Install, change and clean up dependencies in a LibreChat checkout or git worktree without a full node_modules copy. Use before running npm ci or npm install in a worktree, when adding or updating a package, when bun.lock and package-lock.json disagree, or when removing a worktree.
---

# Worktree installs

Bun can keep one copy of each package on the machine and link it into every worktree. Only the
install uses Bun: tests, builds and type checks still run on Node, with the same commands as always.

## Install

1. Use the Bun version in `.bun-version`.
2. On Windows, run `git --version`. Below 2.54, use `npm ci` instead: older versions follow the links
   in `git worktree remove` and delete the shared files, which breaks every other worktree.
3. Run `bun run b:shared` where you would have run `npm ci`.
4. Build the workspace packages as usual, for example `npm run build:packages`.

The store is in Bun's cache. Keep the cache on the same drive as the worktrees, because Windows
cannot hard link between drives and Bun copies the files instead.

If something works after `npm ci` but not after `b:shared`, the code probably imports a package its
workspace does not declare. Declare it. Run `npm ci` in that worktree if you need to rule the layout
out; it replaces the links.

## Add or update a package

`package-lock.json` decides versions and `bun.lock` is rebuilt from it, so never run `bun add` or
`bun update`, and never edit `bun.lock` by hand.

```bash
npm install <package> --package-lock-only -w <workspace>
npm run b:lock
bun run b:shared
```

Commit `package.json`, `package-lock.json` and `bun.lock` together. The Bun Lockfile workflow rebuilds
`bun.lock` and fails when the result differs. After a merge conflict in either lockfile, resolve
`package-lock.json` first, then run `npm run b:lock`.

## Do not touch the shared files

- Never edit a file inside `node_modules`. It is the same file in every worktree. Use an override or a
  patch in the repository.
- Never run `bun pm cache rm` or delete Bun's cache while a worktree uses it. Every worktree would
  lose its packages.

## Repair

If files are missing from the shared store, imports fail in every worktree at once. A plain
`bun run b:shared` does not notice this. Run it once with `--force`, in any worktree that uses the
same `bun.lock`:

```bash
bun run b:shared --force
```

A worktree with another `bun.lock` can use other packages, so repeat it there if imports still fail.

## Clean up

Remove a worktree when its branch is merged. First check `git status --short --ignored` for work or
local files worth keeping, then run `git worktree remove <path>`. The shared packages stay for the
next worktree.
