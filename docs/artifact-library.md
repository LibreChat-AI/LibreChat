# Artifact library

With the artifact library, agents save pages, documents and diagrams as artifacts of their own:
with versions, sharing, and a panel beside the chat that shows them. It is off by default.
Artifacts that a model writes into a chat message (the `artifacts` capability) work without it and
are not affected.

## Turning it on

Follow this order.

1. **Update every server first.** An older server does not know the new data. Set `enabled` only
   once all of them run a release that has the library.

2. **Give artifacts an address of their own.** Artifacts are pages that a model or another person
   wrote. They must never run on the address of LibreChat, where they could reach a session.

   ```yaml
   exhibits:
     enabled: true
     origin:
       url: https://artifacts.example.com
   ```

   - The address must lead to the same LibreChat servers. They tell it apart by the host name, so a
     proxy in front has to pass on the `Host` header unchanged.
   - `https://{artifact}.example.com` gives every artifact a host of its own. This needs a wildcard
     DNS record and certificate.
   - If LibreChat is opened at an address other than `DOMAIN_CLIENT`, list it in
     `origin.frameAncestors`.
   - On one machine, `http://artifacts.localhost:3080` works without DNS or a certificate. If
     LibreChat's own policy is enforced (`CSP_ENABLED=true` and `CSP_REPORT_ONLY=false`), add it to
     `CSP_FRAME_SRC_EXTRA`, because that policy only lets frames load other addresses over https.

   Without an address, agents do not get the tools. **With an address that cannot be used**, for
   example the one of LibreChat, they do get them and save artifacts that nobody can open. The server
   then logs `exhibits.origin cannot be used` with the reason when it starts, so check the log before
   you go on.

3. **Allow the agent capability** by adding `artifact_tools` to `endpoints.agents.capabilities`. The
   list replaces the default, so keep the capabilities you already use.

4. **Check who may use it.** Everyone with the built-in roles may use and create artifacts by
   default, and administrators may also share them. `interface.artifacts` changes this:

   ```yaml
   interface:
     artifacts:
       use: true
       create: true
       share: false # with named people
       public: false # with everyone
   ```

   To try the library with a few people first, leave `exhibits.enabled` off in `librechat.yaml` and
   turn it on for their role with a configuration override.

   Custom roles have no access until an administrator grants it with
   `PUT /api/roles/:roleName/artifacts`. The role editor of the admin panel does not list these
   permissions yet.

5. **Switch it on for an agent**: "Artifact Library" in the agent panel. For this agent the library
   replaces the older artifacts prompt.

Changes to `origin` and `sweep` take effect after a restart.

## What people and agents get

- An agent can save, change, read and list artifacts. Each change is a new version, and older ones
  can be opened and restored.
- The panel shows an artifact without access to the network, cookies or storage. Links ask before
  they open.
- After a change the agent waits up to three seconds to hear how the artifact displayed for the
  person, so that it can repair errors. If nobody has the artifact open, it is told that nothing is
  known. `exhibits.tools.displayWaitMs: 0` turns the wait off.

## Limits

| Setting                 | Default |                                                                   |
| ----------------------- | ------- | ----------------------------------------------------------------- |
| `fileSizeLimit`         | 2 MB    | Largest file                                                      |
| `versionSizeLimit`      | 20 MB   | All files of one version                                          |
| `maxFiles`              | 200     | Files of one version                                              |
| `maxVersions`           | 200     | Older versions are removed, unless they have a label              |
| `maxPerUser`            | 1000    | Artifacts one person may create                                   |
| `tools.inlineLimit`     | 128 KB  | Text a model may write in one call                                |
| `reports.retentionDays` | 30      | How long is kept what went wrong when a person opened an artifact |

One request to the artifact API carries at most 3 MB, whatever these settings allow. A
larger artifact has to be built up over several versions. `librechat.example.yaml` lists all settings.

## Access

- An artifact belongs to whoever created it, or whose agent did. Others see it only if it is shared
  with them, and need the role permission as well.
- The address of an opened artifact is signed, belongs to the person who opened it, and ends within
  two hours. It stops working about 30 seconds after the access was removed, and also with a new
  password or a ban.
- An administrator can manage artifacts but does not see their content unless it is shared with
  them.
- What a page reports about itself is kept for the person who opened it. Others, and their agents,
  never see it.

## If something does not work

| You see                                                                | Check                                                                                                             |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| No "Artifact Library" in the agent panel                               | `artifact_tools` in `endpoints.agents.capabilities`, `enabled`, `origin.url`                                      |
| The panel says that the artifact could not be opened                   | The address leads to these servers, and the proxy passes on `Host`. The log has lines that start with `[exhibit]` |
| The panel stays empty, and the browser console names `frame-ancestors` | `origin.frameAncestors` lacks the address LibreChat is opened at                                                  |
| The panel stays empty, and the browser console names `frame-src`       | `CSP_FRAME_SRC_EXTRA` lacks the address of the artifacts                                                          |
| `The artifact pages are missing` in the log                            | The client was not built: `npm run frontend`                                                                      |
| Agents always hear "pending"                                           | With several servers, chat streams have to be shared through Redis                                                |
