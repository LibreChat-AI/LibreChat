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
- Whoever can view an artifact can make a copy of one version, if their role may create artifacts.
  The copy is theirs and nothing else comes along: no people, no public link, no older versions.
  Agents do the same with `copy_of`. A copy counts towards `maxPerUser`. Public links and shared
  chats do not offer it.
- The panel shows an artifact without access to the network, cookies or storage. Links ask before
  they open. An artifact page opens no peer connections in browsers that support the
  `Connection-Allowlist` header: Chrome from version 152 and current Edge. Firefox and Safari
  ignore it.
- After a change the agent waits up to three seconds to hear how the artifact displayed for the
  person, so that it can repair errors. If nobody has the artifact open, it is told that nothing is
  known. `exhibits.tools.displayWaitMs: 0` turns the wait off.

## Marking an artifact for the agent

People can draw on an artifact in the panel, or on its own page, and add a note to each mark. The
notes go into the composer as an ordinary message, which they read, change and send. The agent
reads where each mark is, and what the page has there, with `read_artifact`.

```yaml
exhibits:
  markup:
    enabled: true
    keep: false # Notes can also be kept on the artifact, for everybody who sees it
    maxNotes: 500 # Kept notes on one artifact
    maxNotesPerPerson: 100 # Those of one person on one artifact
    # retentionDays: 90   # The most days a drawing lasts. Without it: as long as its chat
    maxPerMinute: 30 # Drawings one person may send or keep in a minute
```

- Off by default. Update every server before turning it on: an older one does not keep a drawing
  with its chat, so it is gone after a day.
- Whoever can view an artifact can draw on it. Only that person and the agents that answer them get
  to read the drawing. Others who see the artifact do not.
- A drawing lasts as long as the chat it was sent in, and ends with the artifact and the account.
  One that is never sent ends after a day.
- On a page with [live data](#live-artifacts) the agent gets the kind of each element and none of
  its text.
- "Note on a place" does the same without drawing, for a keyboard or a screen reader.

### Notes on the artifact

With `exhibits.markup.keep`, people can also keep their notes on the artifact itself, where everybody
who can open it reads them.

- The role **Commenter** in the sharing dialog lets somebody view an artifact and leave notes on it.
  Editors and owners can do so too, also where the artifact was shared before this existed. Viewers
  read the notes, and can draw for their own agent.
- Notes show who wrote them and when. Whoever may share the artifact can turn that off with "Notes
  show names" in the sharing dialog. A note then says "Reader 1" and the day, to everybody, owners
  and editors included. The number stands for one person on this artifact alone.
- The line next to "Keep on artifact" says whether others will see the name, and a note stays as its
  author was told. Turning names on again never shows a name on a note that was kept without one.
  Turning them off also hides the names on older notes, which then say "A reader".
- Without names, others can still guess who wrote a note, from its words or because few people have
  access.
- The author of a note is always stored, so that people can delete their own and an administrator can
  look into abuse. No screen and no route shows it: it is `user` in the collection `artifactnotes`,
  next to `noteId` and `artifactId`.
- A person deletes their own notes, and an editor any. They also end with the artifact and with the
  account of their author. `retentionDays` does not apply to them.
- One person can have 100 notes on an artifact (`maxNotesPerPerson`, at most 500), and all people
  together 500 (`maxNotes`, at most 2,000). The list has all of them, so more make it slower.
  No note can be kept further down a page than about 32,000 pixels.
- A note is on one version. The list has those of all versions, and shows a note on its own version.
- Public links and copies of an artifact have no notes, and do not say that there are any. Whoever
  only manages artifacts sees none either.
- An agent reads a kept note only when somebody adds the notes to a message.
- Nothing that the page contains is stored with a note.
- The rules under `filters.files` apply to the text of a note before it is stored.
- Turning `keep` off hides the notes and deletes none.
- Set `keep` only after every server was updated, and take it out before going back: an older release
  does not start with a setting that it does not know. A server of an older release does not list an
  artifact for a Commenter. The address of the artifact works there, and nobody sees more than they
  should.

## React artifacts

With `exhibits.react.enabled`, agents can also write an artifact as React components. When it is
saved, its files are built into one page in the sandbox of the Code API, which has no access to the
network. The result is kept with the version, so opening an artifact never builds anything.

1. Update the Code API to a release whose sandbox has the `artifact-build` program, and set
   `LIBRECHAT_CODE_BASEURL`.
2. Update every LibreChat server. An older one cannot show what a newer one has built.
3. Set `exhibits.react.enabled: true`.

- Only the packages that come with the sandbox can be imported. The agent is told which ones.
- Files that do not build are not saved. The agent gets the errors, and a person who edits the text
  is led to the line of each one.
- A build counts against the code execution limits of the person. `exhibits.react.timeoutMs` ends
  one that takes too long.
- The code view shows the files that were written. Everyone else, such as a visitor with a public
  link or a reader of a shared chat, gets the finished page and not its source code.
- Builds always run in the deployment's own Code API, also for agents that work on a machine of
  yours.
- Turned off, artifacts that were built before still open, and can be renamed, restored and copied.

## Artifacts inside artifacts

With `exhibits.embeds.enabled`, a page can show other artifacts inside itself, for example a board of
several reports. Update every server before turning it on: an older one leaves them out when it saves
a new version.

- An agent names the artifacts of a page when it saves it, up to `maxPerPage` (8). It can only name
  those that the person in the chat may open.
- Everybody sees only what they may open by itself. In place of anything else they see a short line,
  which is the same for every reason. Sharing a page shares nothing that is inside it.
- An artifact is shown in the version that was current when the page was saved, unless the page asks
  for the newest.
- On a public link, an artifact is shown only if it has a public link of its own that shows the same
  version, and if whoever made the page public may share it as well. The share dialog lists what
  visitors will not see before the link is made. In a shared chat, it is shown only if the chat
  shares it too.
- An artifact inside a page shows none of its own, only a line with a link to it.
- With live artifacts turned on, a page can let an artifact read live data inside it. Each person is
  asked for each of them separately. The whole page then follows the rules of a live page.
- One person can open `opensPerMinute` (60) artifacts inside pages in a minute.

```yaml
exhibits:
  embeds:
    enabled: true
```

## Shared records

An agent can build a small app whose entries survive closing the browser. Try asking it to
“Create a shipment dashboard with shared records. Show the shipment number and status, and let
contributors add a shipment.” The dashboard starts private. When the owner shares it, the people
they add see the same entries, including those saved before they joined.

Follow [Turning it on](#turning-it-on) first. Once every server has been updated, add `records`
under `exhibits` in `librechat.yaml`. It is off by default. The example shows the default limits.

```yaml
exhibits:
  enabled: true
  origin:
    url: https://artifacts.example.com
  records:
    enabled: true
    maxRows: 250
    maxRowBytes: 4096
    maxPerMinute: 30
    refreshSeconds: 5
```

Use **Share** on the artifact to grant access. The deployment still controls who may share
artifacts with `interface.artifacts`.

| Role                | What the person can do                                                      |
| ------------------- | --------------------------------------------------------------------------- |
| Viewer or Commenter | Read the records. A Commenter can also leave notes where notes are enabled. |
| Contributor         | Read and add records.                                                       |
| Editor              | Read, add, replace and delete records and publish changes to the app.       |
| Owner               | All of the above, plus sharing and deleting the artifact.                   |

Choose **Show records** to let the current version read the entries. Chrome 152 and later and
current Edge can display records when the browser passes the same isolation check as a
[live artifact](#live-artifacts). Review each proposed change in LibreChat and confirm it
before it is saved. **Hide records** reloads the app and clears unsaved input. Reopening the app
requires approval again.

- Publishing or restoring a version keeps the current records. Restoring the code cannot undo a
  record change. Changes to the app should keep reading the fields earlier versions wrote.
- Historical versions, public links, shared chats and embedded views cannot read records. A copy
  starts with an empty set. The artifact tools expose the files and the fact that the app uses
  records. Keep actual entries out of the files.
- Archiving the artifact or disabling the feature makes the records unavailable. Deleting the
  artifact removes the records. There is no separate history of record edits.
- An open panel polls for changes every `refreshSeconds` (2 to 300 seconds). The server rechecks
  access each time. A page watching for records picks up changes on its next refresh. Two people
  can add rows at the same time. When two edits to one row conflict, the second person must check
  the latest values and try again.

### Building a form

Set `records: true` when calling `create_artifact` for a new HTML or React app. This choice stays
with the app. Use a separate classic script file for HTML. Pages with records cannot declare
external tool calls or embeds. They work with `exhibits.live.enabled` off.

Draw the form before asking for records. The first call waits for approval. For example, a
shipment form can start with its submit button disabled and an empty list.

```html
<form>
  <label>Shipment <input name="shipment" required /></label>
  <button disabled>Add shipment</button>
</form>
<p id="status" role="status">Waiting for access to shared records</p>
<ul></ul>
<script src="app.js"></script>
```

In `app.js`, render entries as text and preserve the draft until LibreChat confirms the save.

```js
const form = document.querySelector('form');
const button = form.querySelector('button');
const status = document.querySelector('#status');
const list = document.querySelector('ul');
let saving = false;
let canAdd = false;

const stop = window.librechat.watch('records', {}, (reply) => {
  canAdd = reply.ok && reply.data.canAdd;
  button.disabled = saving || !canAdd;
  if (!reply.ok) {
    status.textContent = 'Shared records are unavailable.';
    return;
  }
  status.textContent = canAdd ? 'Everyone with access can see saved shipments.' : 'View only';
  const items = reply.data.rows.map(({ values }) => {
    const item = document.createElement('li');
    item.textContent = values.shipment;
    return item;
  });
  list.replaceChildren(...items);
});

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!canAdd || saving) return;
  saving = true;
  button.disabled = true;
  const shipment = form.elements.shipment;
  shipment.readOnly = true;
  const reply = await window.librechat.call('add_record', { shipment: shipment.value });
  if (reply.ok) form.reset();
  shipment.readOnly = false;
  saving = false;
  button.disabled = !canAdd;
});
```

Call `stop()` when the view unmounts. Each row has `id`, `revision` and `values`. If
`reply.data.canEdit` is true, offer `replace_record` with the complete new values plus the
original `id` and `revision`, or `remove_record` with just those two fields.

Each row holds one to eight strings, finite numbers or booleans. Field names start with an ASCII
letter and contain up to 64 ASCII letters, digits or underscores. The names `id`, `revision`,
`constructor` and `prototype` are reserved. Each string can contain up to 2,048 UTF-16 code
units. The UTF-8 encoding of the JSON values must fit `maxRowBytes` (at most 8,192).
`maxRows` allows up to 1,000 rows per artifact. `maxPerMinute` limits how many changes each person
can submit across all artifacts in one minute. Reading the dashboard and uploading files do
not count toward that limit. The deployment's file filters apply to entries.

## Live artifacts

With `exhibits.live.enabled`, a page can read current data: it calls tools of MCP servers when it is
opened, with the access of the person who looks at it. The data goes to that person's browser and is
not saved in the artifact. Update every server before turning it on.

- An agent declares the calls of a page when it saves it: the tool, the fixed arguments, and the few
  values that the page may choose. The page can make no other call. An agent can only declare tools
  that it has itself. The chat, the share dialog and the page's **Access** button show what was
  declared.
- Before a page makes its first call, the person sees every call with its arguments and chooses
  what to allow, and which servers get their company sign-in. They are asked again when a call changes, when somebody else changes the artifact,
  and after `consentDays` (90). **Access** takes it back.
- Only tools that say they only read can be used (`readOnlyHint`), and only if no approval rule of
  the deployment asks about them or denies them. When a server says nothing about any of its tools,
  LibreChat cannot tell. Then a page can declare them all the same, but the person is told so and
  has to tick each one. To rule that out, name the allowed tools in `live.mcp.allow`.
- A copy keeps the calls of the page it was made from. An agent can only copy such a page if it has
  the tools itself.
- A page can use the servers of the person who looks at it, also their own. `live.mcp.allow` limits
  it to the servers and tools you name there, and `live.mcp.exclude` leaves some out.
- Servers of your deployment that use the company sign-in work as well: with `obo`, or with
  `{{LIBRECHAT_GRAPH_ACCESS_TOKEN}}` or `{{LIBRECHAT_OPENID_ACCESS_TOKEN}}` in a header. Each person
  reads with their own sign-in, and is told before they allow it. The page never gets a token. Who
  has no company sign-in, or an old one, is asked to sign in. If your identity provider refuses to
  issue a token for a server, LibreChat asks it again after 5 minutes at the earliest
  (`live.mcp.exchangeRetrySeconds`), or after a new sign-in. To leave such a server out, name it in
  `live.mcp.exclude`.
- Servers that a user has added with `obo`, and servers that need values of a chat, do not work.
- Live data is shown in Chrome from version 152 and in current Edge. Other browsers show the page
  without data and say why, because they cannot keep a page from passing on what it reads. Public
  links and shared chats never show live data.
- Every call counts against `callsPerMinute` for one artifact and `callsPerMinuteTotal` for one
  person. A page that is opened again within `cacheSeconds` uses the results that the browser has.

```yaml
exhibits:
  live:
    enabled: true
    mcp:
      allow: # (optional) only these
        warehouse:
          tools: [run_report]
      callsPerMinutePerServer: 600 # (optional) all people together
```

## Files that exist already

An agent can copy a file into an artifact instead of writing its content again. That is the only way
for pictures and other binary files. It can copy:

- Files of the chat: what the person attached, and what the agent's code produced there. Files that
  the person has left out of the chat are not copied.
- Files of the chat's project, also those that other members have added, as long as the person may
  open the project and project files are on.
- Files of the sandbox that the agent works in, if it runs code in the sandbox of your deployment.
  Files on a connected computer are not copied.

The artifact gets a copy. Everybody who may open the artifact sees it, and it stays when the
original is changed or deleted. Files that belong only to the agent are not copied, because the
person cannot open them either. The content rules under `filters` hold for each copied file. If one
file cannot be copied, nothing is saved.

Copying a workspace file into an artifact follows the rules for reading that file: what
`endpoints.agents.toolApproval` and hooks say of `read_file` also holds for the copy. The person is
asked once for the whole call.

One call copies at most `tools.maxReferences` files, within `fileSizeLimit` and `versionSizeLimit`.

## Limits

| Setting                 | Default |                                                                   |
| ----------------------- | ------- | ----------------------------------------------------------------- |
| `fileSizeLimit`         | 2 MB    | Largest file                                                      |
| `versionSizeLimit`      | 20 MB   | All files of one version                                          |
| `maxFiles`              | 200     | Files of one version                                              |
| `maxVersions`           | 200     | Older versions are removed, unless they have a label              |
| `maxPerUser`            | 1000    | Artifacts one person may create                                   |
| `tools.inlineLimit`     | 128 KB  | Text a model may write in one call                                |
| `tools.maxReferences`   | 50      | Files that one call may copy into an artifact                     |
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

## Shared chats

A shared chat names its artifacts and gives away nothing else of them. Whoever shares the chat can
turn on **Include artifacts** in the dialog. Everyone the chat is shared with can then open each
artifact at the version the chat shows, with all files of that version, and cannot change it. Of a
[React artifact](#react-artifacts) they get the finished page without its source code.

- Included are the artifacts that this person may share, up to 50, the newest first. The others
  stay closed, and the dialog says how many. The right to share is needed for as long as the chat
  shows the artifact: `interface.artifacts.share` for a chat shared with named people, and
  `interface.artifacts.public` for one shared with everyone.
- Readers without an account also need `exhibits.publicLinks.enabled`.
- An artifact closes within 30 seconds when the chat is no longer shared, when the link is updated
  without artifacts, or when the artifact is archived or deleted.
- A later version is not shared by itself. Update the link to share what the chat shows then.
- Whoever continues a shared chat gets a copy of the chat without its artifacts.

## Public links

With `exhibits.publicLinks.enabled`, `ALLOW_SHARED_LINKS` and a role that may share with everyone
(`interface.artifacts.public`), whoever may share an artifact can make a link in its share dialog.
Anyone with the address sees one version of the artifact, with all its files, without an account. Of
a [React artifact](#react-artifacts) that is the finished page without its source code.
Update every server before turning it on.

- A link shows the version it was made for, or always the newest one. With "always the newest",
  each change, also one an agent makes, becomes public within 30 seconds of being saved.
- A page someone already has open keeps its version for up to two hours after a newer one is
  published. To take a version back, withdraw the link or pin it to another version: that ends it
  on open pages within 30 seconds, on every server. Replacing the address does the same for the old
  address.
- Links end after `defaultDays` (30) unless the person chooses otherwise; `maxDays` sets the most.
- An address that does not work, has ended or was withdrawn always answers "not found". So does
  one network address that opens more than `opensPerMinute` links, or more than
  `refusalsPerMinute` that do not work. With several servers the counts are shared through Redis.
  Behind a proxy, `TRUST_PROXY` has to be set, or every visitor shares the proxy's address.
- The page is not indexed by search engines and sends no referrer.

## If something does not work

| You see                                                                | Check                                                                                                                                                |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| No "Artifact Library" in the agent panel                               | `artifact_tools` in `endpoints.agents.capabilities`, `enabled`, `origin.url`                                                                         |
| The panel says that the artifact could not be opened                   | The address leads to these servers, and the proxy passes on `Host`. The log has lines that start with `[exhibit]`                                    |
| The panel stays empty, and the browser console names `frame-ancestors` | `origin.frameAncestors` lacks the address LibreChat is opened at                                                                                     |
| The panel stays empty, and the browser console names `frame-src`       | `CSP_FRAME_SRC_EXTRA` lacks the address of the artifacts                                                                                             |
| `The artifact pages are missing` in the log                            | The client was not built: `npm run frontend`                                                                                                         |
| `build_unavailable`, or "cannot be built at the moment"                | The log has lines that start with `[exhibit]`. `LIBRECHAT_CODE_BASEURL`, the release of the Code API's sandbox                                       |
| A page says that live data is off, or shows no data                    | `live.enabled`, the browser, and what the line below the page says. **Access** lists what cannot be used                                             |
| An artifact inside a page "is not available to you"                    | It is gone, this person may not open it, or on a public link it has no link of its own that shows this version. The text is the same for all of them |
| An artifact inside a page "could not be loaded"                        | The server did not answer or refused too many requests (`opensPerMinute`). **Retry** asks again                                                      |
| Agents always hear "pending"                                           | With several servers, chat streams have to be shared through Redis                                                                                   |
