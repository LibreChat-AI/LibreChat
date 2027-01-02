# Changelog

## Unreleased

- Download links and images that a reply writes as `sandbox:/mnt/data/...` work again when `mdast-util-to-hast` 13.3.0 is installed. It emptied their address, so the link did nothing.
- `travel`, `JointRequest`, `useAskQuestionsForm`, `askQuestionsFormFamily`, `lateTextAtom` and `fieldAnswerAtom` are exported for hosts that join a waiting request or question to their message box. Holding Enter on a button in the composer presses it once.
- `PendingToolApprovalPanel` takes `oneClick`: one press on Approve or Reject decides and sends, with the package's own controls. It is off by default, and a stop that asks for tools keeps the panel with its separate Submit step. `ToolApprovalRequests` draws the same cards on a page outside a chat, such as a review page.
- Stopping the first message of a new chat in `ChatPanel` now cancels or fences that run by request ID. Leaving the chat keeps Stop in effect, including on older servers that need the stream ID from a late start. If Stop remains unconfirmed, sending retries Stop first and keeps the new draft in the box if that fails. The warning clears when the server refuses the start or the run ends. The panel checks for saved messages before returning the original text and offers Retry if it cannot read them.
- Continuing a cut-off reply keeps the text, reasoning, tool calls, files and citations already written visible until the new reply starts streaming, in both `ChatPanel` and the main chat, and restores the prior branch if the server refuses the request.
- In a wide browser window, a narrower `ChatPanel` now keeps its messages in line with the composer instead of letting them sit closer to the panel's sides.
- An answer that is complete no longer says that it stopped before it finished when the page is loaded again in the moment it ends.
- Two queued messages that are answered quickly one after the other no longer leave the chat at "Generating a reply…". It stayed there for half a minute or longer, and a message sent from the queue waited with it.

## 0.1.0-next.26

- A host that passes `renderVisual` in its message parts host draws visuals that the model wrote as a page of its own: a `visual` block of the kind `html`, with the page below the first line. That page is never part of the chat itself, so the host has to run it in a frame that reaches nothing. Without `renderVisual`, people read its title and its sentence.
- A reply can hold a small drawing: a fenced block of the language `visual` with one JSON object is drawn as a line, area or bar chart, a comparison, a flow, a timeline or a calculator, in the chat's own font and theme colors. The drawings load with the first one on the page. A block that cannot be drawn shows its words and values, and a copied reply holds them as text and a table. `readVisual`, `describeVisual`, `visualsToText` and `visualsToSpeech` are exported from `@librechat/chat`. The reader of the block is part of `librechat-data-provider` and needs a release of it after 0.8.533. A copy has the words beside the model's own, such as "estimate", in the reader's language; `visualWords` gives them to `visualsToText`.
- An answer stays in the chat when a queued message starts right after it. It could turn blank, or leave the chat with everything above it, when the queued message was answered.
- A reply that a person stopped before its first word reads "Stopped" in a quiet line, also after a reload. It showed the red notice of a reply that broke off.
- An answer that another program asked for, as with a run started through the API, shows as it is written, for a host that passes `useAnswer` in its messages host. Without it the row keeps the waiting dot until the answer is there.
- Hosts can use `bindPauseCardText` to keep typed answers and approval notes between visits without restoring decisions.
- `ChatPanel` shows a question of the `ask_user_question` tool once. It drew the question a second time above the card that takes the answer.
- A question of a tool that a subagent runs shows below the row of the subagent and in its opened conversation, and names the subagent. The tool was told that nobody can answer.
- The header of a tool group shows how many calls were stopped, also when the names of its tools are long. The count was cut off.
- The header of a titled group of steps still shows how many calls were stopped once the work ends. The count disappeared then.
- A queued message stays in the queue when nobody can tell whether its start reached the server, and says "May already have been sent". It was lost.
- A steer that is sent again by hand takes the code approval mode that the message box shows. It kept the mode of its first try.
- A tool call that the rules refuse inside a running program shows as not run, with the reason, while the program still runs.
- A tool call that a rule or a hook refused reads as not run in every place, also in the thread of a background subagent. It read as run.
- The card of a subagent that was edited during an answer says why it cannot run again until a new message. It read as run.
- `AnsweredQuestions` is exported from `@librechat/chat/components`: an agent's questions, each with its answer below. `ApprovalCard` takes `decision`, for a decision that was already sent.
- A finished answer names the PDFs with more than 150 pages, from which OpenAI reads only the text after page 150. It needs a LibreChat server that counts the pages.
- The form for a tool's input refuses times that do not exist, and treats a number field with only spaces as empty. It sent the spaces as 0.
- Disabled entries of a menu are dimmed in the default theme too.
- The card of a question ends before the message jump list. It ran below the list.
- In Safari, closing an artifact that was opened with the mouse leads back to its link. The focus was lost.
- A turn that failed because the server could not check a PDF in time counts as a failure of a file, like the other file errors. It needs a LibreChat server that sends `file_check_unavailable`.

## 0.1.0-next.25

- A reply that a person stopped ends with what was written so far, without a notice below it, also after a reload. It needs a LibreChat server that saves who ended the reply (`finish_reason: 'cancelled'`); replies stopped earlier keep the notice, as does a reply stopped before its first word. A reply that ended by itself, such as at the step limit, says so as before.
- `ChatPanelPicker` shows an agent's own picture where `describe` names no `icon` for it. Pass `icon: null` for a row without one.
- An answered question stays with its own question when a provider uses a tool call ID again. A later question could show the earlier answer, and its group could close while it was still open.
- Tool details opened while a reply is running stay open when the reader leaves the chat and comes back to the saved reply.
- The message jump list shows the words of a question sent over the Responses API with several parts. It showed them as JSON.
- `cancelQueued` and `useCancelQueuedTurn` get `resend: true` when a queued message is taken back to be sent at once. A host that passes it on to the server keeps the messages behind it waiting for the reply. A host that ignores it works as before.
- A decision, an answer or a tool's input sent while the server cannot run agents waits up to two minutes and is sent again. When that is over, the card says that nothing was sent instead of a general error, and the reader can try again.
- A file that was deleted or cannot be read says "No longer available" in a citation, without a download. It blamed the file type and offered a broken download.
- A tool call that was refused reads as not run everywhere: in a subagent opened from a shared chat, in the progress of a background subagent, and in the header of a group with long tool names, where the count was cut off.
- A queued message that was not sent shows its words on narrow screens, with the reason below them.
- `ToolInputCard` and `AnsweredInputs` are exported from `@librechat/chat/components`: what a tool asks its reader while the call waits, and what the reader answered. A host that submits decisions itself through `ResumeSubmitContext` passes `toolInputs` with the open questions and where the answers go. Without it the card only shows the question.

## 0.1.0-next.24

- A command stopped at its time limit or for lack of memory counts as failed again, and its card says why. Commands whose run time or memory was measured read as successful.
- `buildOptimisticConversation` dates a new chat whose pane holds a blank `createdAt`. The blank one was kept, so a chat started in the open tab had no creation date until a reload.
- `SelectionMenu` takes the place of `QuoteButton`, the button shown at selected text in messages. Beside quoting, it offers to ask about the passage in a side chat, when the host passes `onAskBeside`, and to dictate a reply, when it passes its dictation as `useDictation`. `QuoteButton` is still exported and is the same component. The label on it is now "Quote", its test id is `selection-menu`. Alt+F10 moves the keyboard focus to it, or the chord a host passes as `shortcut`.
- The button for selected text stays when the last paragraph of a message is triple-clicked, when the selected answer finishes being written, and comes back when the selection is scrolled out of view and in again. A repeated quote, and one more than a message can hold, are explained instead of ignored.
- Quoting a passage opens a field at the text for a reply to it. Enter or "Add to message" adds the passage and the reply to the next message, and several can be added before it is sent. A passage with a reply goes out in the text of the message, as a Markdown quote followed by the reply. A passage without one goes out in `quotes`, as before. `pendingRepliesByConvoId` holds the replies that wait for the next message, and `useComposerItems` lists them with `reply` and `edit` when its third argument says the chat can open the field.
- The message navigation takes the pointer only where its marks are. It covered the last 60 px of the lines beside it, so a word there could not be selected.
- A host can name the tools of its MCP servers: `toolLabel` in `ToolCallChrome` returns the words for a tool, and its row, its group and the activity line say them instead of the tool's own name. `clickHouseToolLabel` in `@librechat/chat/clickhouse` has them for a ClickHouse server's tools. Without `toolLabel` nothing changes.
- `requestSideChat` begins an ask for a side chat that has to wait on something first, and tells whether the reader still wants it when that has arrived.
- The fork panel opened with the keyboard keeps its options in reach when `@ariakit/react` 0.4.45 is installed. Its info box opened by itself and covered them.
- `@ariakit/react` is pinned to 0.4.45, the version the package is tested with.
- `ChatPanel` and `ChatPanelRoot` take `notificationPosition`, the edge or corner of the panel its notifications appear at. At the bottom they sit above the message box. Without it they stay at the top center.
- `ChatPanel` shows a sent message and an empty reply at once. Until the server answered, a new chat kept its landing and a saved chat its old messages, with the message box already empty. A message the server refuses leaves the chat again and is back in the box.
- Stopping a message in `ChatPanel` before the server has answered shows no error. It said that the message could not be sent and that the connection was lost. The host still hears `unconfirmed`, since the server may have started the turn.
- `ChatPanel` says when a reply stopped before it finished, also when the reader stopped it, and when a content filter stopped it. A reply made of parts, such as text and tool calls, looked complete.
- When a tool of an MCP server asks the reader for something while it runs, `ChatPanel` shows the question in the chat and sends the answer back to the tool.
- The row of a running MCP tool shows how far the tool is, when its server reports it.
- `ChatPanel` makes its connection anew when `sessionKey` changes. Requests that began under the earlier key stop with an error, and are not sent with the new account's headers or payload.
- A single tilde no longer strikes text out: `20~60 and 30~50` stays as written. Two tildes on each side still do.

## 0.1.0-next.23

- In browser windows narrower than 640 px, `ChatPanel`'s messages sit 12 px from the panel's sides, in line with the composer. They touched the edge.

## 0.1.0-next.22

- Message actions: a saved rating opens its reasons with the current choice checked, and can be removed there or in the note dialog. Fork shows all its options at once, and deleting a message asks first. Regenerate ignores repeated clicks while it spins.
- Reopening a reply's More options shows the rating that was just saved. Both choices showed again until the page was reloaded. A rating that fails to save goes back to the one before.
- Confirmation dialogs, the side panel, the subagent panel and enlarged images use the same dialog surface as the rest of the app, with the theme's corner radius.
- The skill and section icons in messages, the composer tray and the panel layout are the app's shared section icons.
- Image previews in the composer resolve stored `/images/...` paths under a deployment base path. They showed an empty tile when LibreChat ran under a prefix.
- An artifact the agent has read gets the row that opens it, like one it created or changed. In a shared chat an artifact row says "Not shared with this chat." unless the chat was shared with its artifacts, and "No longer available." once that ends. It needs a LibreChat server that reports this.
- A successful or running call to the artifact guide is left out of a reply's tool calls, and `withoutQuietGuide` does the same for a host that renders the parts itself.
- Approving, rejecting or answering a paused run is refused while the user's balance is empty. The approval card, the review panel and the question cards say why, and the same decision works once there is balance again.
- A model's edit to a skill under review pauses on an approval card with the change as a diff (`DiffBand`, exported). An automatic edit is labeled, and a host that implements the optional `useSkillUndo` hook (`SkillUndo`, `SkillUndoResult`) offers Undo and the skill's history.
- A request refused because its PDFs exceed the provider's page limit (`document_page_limit`) has its own error. A tool approval whose hooks cannot load or run is treated as needing approval.
- The workspace approval mode a host picks is kept when a model preset names another one.
- The package is built with TypeScript 7.1. Its types are still checked with TypeScript 6.0.3 in a consumer build.

## 0.1.0-next.21

- `ChatPanel` shows the new branch from the click when a reply is regenerated or continued, or an edited prompt is sent again. The old reply and every turn after it stayed on the page until the server answered, and went away only then. If the server refuses the turn or cannot be reached, the old messages come back with the same answer on show, the reader where they were, and the failure.
- `ChatPanel`: Stop pressed before the server has answered a message ends the reply on the server too, and the chat then shows what was saved of it.
- `ChatPanel` and `ChatPanelRoot` take `renderMessageIcon`, the host's own icon beside a message's author. Without it, and for each message it returns `undefined` for, the icon is the one it was.
- The card of an artifact an agent saves says that its result is being checked, and then how many problems it has. It needs a LibreChat server that reports this.
- The tool an agent uses to look at an artifact again, `inspect_artifact`, has its own name and the artifact icon.

## 0.1.0-next.20

- `ChatPanel` and `ChatRoot` take the whole width of the element they render in. In a flex or grid container that does not stretch its items, such as a column with `align-items: flex-start`, the chat was as narrow as its history, and 0 pixels wide without one. `ChatPanelMain` does the same in a column of the host's own.
- A reply that stops because a tool call was cut off at the model's output limit says so to the reader, and its `turn` event ends with the reason `output_limit`. It needs a LibreChat server that reports this.

## 0.1.0-next.19

- A follow-up the reader sent while the first reply of a new chat was running is shown when it becomes the next turn. The chat could stay on Stop without drawing it, though the reply was finished and saved on the server.
- A queued follow-up that has already been answered no longer stays below its reply as the next turn until the next poll, up to 30 seconds later. That happened when the reader came back after the server had let go of the finished run. The server's record of how that run ended now clears it.
- `ApprovalPick` takes an optional `generationCreatedAt`, the run the reader was looking at when they picked an approval mode. With it, the mode of a newer run replaces the pick. Without it, a pick stands as before.
- An artifact whose attributes are separated by commas (`:::artifact{identifier="a", type="b"}`) stays one block of Markdown while a reply is written. It used to be split as plain text. For a host that reads artifacts itself, the root entry has `artifactDirective` (micromark) and `remarkArtifactDirective` (remark), which accept such a header next to the stock directive plugin.

## 0.1.0-next.18

- The ClickHouse card's table no longer traps the keyboard. It is one stop for Tab, which goes on to the next control and, with Shift, back to the one before. The arrow keys still move between cells, and a dialog around the card keeps the focus in it.
- `ChatPanel`: after a click in the messages, the arrow and page keys scroll them, also where the host has something focusable around the panel, such as a dialog. `MessagesView` already did.
- Dark mode: numbers, types and attributes (`#e65e97`) and titles (`#f55764`) in code blocks are lighter. They had a contrast of 3.4:1 to 4.4:1 on the surfaces code is drawn on, and now have at least 4.5:1.

## 0.1.0-next.17

- A host can tell a lost sign-in and a reached limit from other failures. `cause` is `sign_in` or `limit` on the `turn` events `refused` and `failed`, on what `send` and `open` resolve with, and on the controller's snapshot until the next try. The reader is told which of the two it is, in place of a general failure. Existing fields keep their values.
- `ChatComposer` takes `{ accepted, cause }` from `onSend` too. A boolean works as before.
- The keyboard focus is no longer lost when Stop or the control that scrolls to the newest message goes away. It moves to the message field, except on a touch screen, where that would open the keyboard.

## 0.1.0-next.16

- `ChatPanel` lets go of everything it read when it unmounts. Its cache used to keep the chats, and a timer for each request, for five more minutes.
- Dark mode: keywords in code blocks are slightly lighter (`#3197d4`). On a code surface as light as `#282828` they had a contrast of 4.46:1, and now have 4.57:1.
- Opening a chat mounts what its thread holds once. It was drawn, taken down and drawn again as soon as the panel began to follow the chat, so every row, a host's own parts among them, mounted twice.
- A new chat the reader left before it had a title gets its name in the history once the server has written one. It used to keep the server's placeholder until the history was read again for another reason.

## 0.1.0-next.15

- `@librechat/chat/clickhouse` is a new, optional entry: a card for the tools of a ClickHouse server, with the query, its rows, services, tables and costs in views of their own. `clickHouseToolInfo()` gives it to every server whose name contains `clickhouse`, and `ClickHouseToolCard` is the card by itself. A host that uses it installs `@clickhouse/click-ui` and `dayjs`; for any other, nothing is installed or loaded. A host can pass a `chart` and `queryActions`.
- `extendPartRenderers` takes `matchToolInfo`, which finds the body of a tool's card by its server or its name without the server. A body named in `toolInfo` still wins. Bodies also receive `functionName` and `domain`.
- The `turn` event that ends a reply has `firstTextMs`, the time from sending to the first text of the answer. Reasoning and tool calls are not text, so the time they take before it counts.
- A reply the reader left for another chat now ends with the same `reason`, `tools`, `code` and `durationMs` as one in the open chat, so `output_limit` is told there too. The panel reads the saved reply for that, with one more request for each reply that was left (`loadMessage` in `ChatBackend`). `durationMs` needs a LibreChat server that says when the turn ended.
- A reply that was left, and followed by a newer turn before the panel asked about it, no longer ends without an event.
- `MessagesView`: after a click in the message list, the arrow and page keys scroll it again. The list takes the focus for that, without a ring and without a stop of its own for Tab. `ChatPanel` draws its own list, which is unchanged.
- Asks for `@radix-ui/react-dialog` `^1.3.1`.

## 0.1.0-next.14

- `ChatPanel` and `ChatPanelComposer` take `placeholder`, a hint shown while the message field is empty. Without it the field stays blank, as before.

## 0.1.0-next.13

- Every entry can be imported in plain Node as an ES module, such as by a server or a test without a DOM. `/host`, `/components` and `/markdown` threw `document is not defined`. Drawing a panel still needs a browser.

## 0.1.0-next.12

- `ChatPanel` and `ChatPanelComposer` take `mentions`: sources of the host's own records, offered when the reader types `@` anywhere in a message. A source searches, at once or with a promise, and says what a pick does: write text, list another source, or act by itself. The message stays ordinary text. Without `mentions`, nothing changes.

## 0.1.0-next.11

- The `turn` event of a reply that ended early has a `reason`: `user` when the reader pressed Stop in the panel, `output_limit`, `tool_call_limit`, `replaced`, or `unknown` when the server did not say. A reply that reached the output limit ends as `finished`, as before, and its `reason` is how to tell.
- The `turn` event of a regenerated reply names the reply it writes again as `replacesId`, and a `feedback` action says with `hasText` whether the reader wrote something. Neither holds any text.

## 0.1.0-next.10

- A reply in `ChatPanel` no longer shows the raw markers of its citations, such as `turn0search0`, while it streams or once saved. They are taken out where no `citation` element is given through `markdownExtensions`; a marker in code stays.
- Copying a reply that was saved as text alone leaves out the `\ui{…}` markers of the resources it draws, as it did for a reply of content parts. A prompt keeps a marker its author typed in both forms. The line that tells what a running reply is doing and the previews beside the message list leave out the markers of citations and resources too.
- While a web search runs, `ChatPanel` shows the sources it finds later too. Until now only the first ones appeared before the reply was saved.

## 0.1.0-next.9

- Opening a chat whose reply is running, or sending a turn, no longer flashes the control that returns to the newest message. The trip to the end is no longer taken for over as it starts, after which the panel could stop following the reply.
- The composer keeps its Stop button until the saved copy of a finished reply is read. The saved messages above are drawn once at that point, where it was three times, and no longer for each turn that starts.

## 0.1.0-next.8

- `onEvent` tells what came of each turn: `accepted`, `refused` or `unconfirmed`, and then `finished`, `failed` or `stopped`, also for a reply the reader left for another chat. Every `turn` event and `conversation` `created` carry the same `turnId`. None holds any text. A listener that reads fields without checking `type` first no longer compiles.
- `ChatPanelMessages` takes children for each message's toolbar. `ChatPanelAction` is a button of the host's own, after LibreChat's, for the messages `when` picks. `ChatPanelFork` lets the reader branch a chat into a new one from any message; it is off unless a host renders it. `ChatBackend` gains the optional `forkConversation`.
- `ChatPanelPicker` takes `describe`, which puts a line of text and an icon beside an agent's name. The host's own choices take a `description` too.
- `onEvent` tells of `action`: a copy, an edit saved in place, a rating and a step between branches, with the message and the chat. `disclosure` is told when the reader opens or closes a reply's reasoning, a tool's card or a group of steps. A fork is a `conversation` with the new reason `forked`.
- A message the server refused is reported beside the composer alone, no longer together with "Could not load this chat". A reply whose connection dropped and a refused Regenerate or Continue have messages of their own, and Retry asks for that reply again.
- When the connection drops before a turn began, its text is kept until it is known whether the server ran it. If it did not, Retry puts the text back in the composer or the editor. A turn the reader stops before it runs gives its text back too, and `send` answers it with the new code `stopped`. A host that switches over every code has to handle this one too.
- A reply made only of resources the host draws no longer offers a Copy that copies nothing.
- A streaming reply shows a file, search result or `ui://` resource that arrives as an event named `attachment`, as a host's own server may send it. Until now it appeared only once the reply was saved. LibreChat's server sends the same data inside a `message` event, which was read before and still is.

## 0.1.0-next.7

- A controller can `send` a turn, also into another chat or before a panel is mounted. The promise settles once the server runs the turn and tells a refused turn from one that may have been delivered. `setDraft` and `focus` reach the composer.
- The composer's unsent text outlives the panel, and `drafts` keeps each chat's in a storage such as `sessionStorage`. A turn the server starts and then refuses, such as one to a deleted agent, now puts its text back in the composer.
- Sending an edited prompt again no longer loses the edit when the server does not run it: the editor opens again with the text and says so.
- `ChatPanelLanding` draws the host's own content in a new chat, such as a greeting or suggestions.
- A host can draw the MCP `ui://` resources a reply names. The new slot `renderResource({ resource, messageId, conversationId })` is called where the reply's text holds `\ui{id}`, in saved chats, while a reply streams, and for a resource an earlier turn returned. `\ui{id1,id2}` puts several in a carousel. Return `null` to draw nothing, and check `resource.mimeType` before trusting its content. With the slot, copying a reply leaves the markers out. Without it nothing changes: markers stay text.

## 0.1.0-next.6

- `createChatController` and the `chat` prop let a host open chats, start new ones, choose what they run against and read which chat a `ChatPanel` shows. A controller outlives its panel, so a docked panel and a full-size one can show the same chat in turn.
- A chat can run against a model spec or a plain endpoint, not only a saved agent. `defaultTarget` is where new chats go when nothing is chosen, and a new chat whose remembered agent is gone moves to it.
- **Behavior change:** a saved chat opens on the target it last ran against, so its next turn needs no pick. Until now the panel sent it to whichever agent was picked before, and to none without a pick. A pick made in the open chat still wins. When the stored agent is gone the panel says so and waits for another choice.
- `ChatPanel` is now made of exported parts, from `ChatPanelRoot` to `ChatPanelComposer`. A host that wants another layout, or no history, renders the parts itself, with its own elements between them. `ChatPanelPicker` takes the host's own choices, and `ChatPanelLink` puts a row of the host's own in the picker or the history. `ChatPanel` itself draws the same as before.
- `ChatPanel` gains `onEvent`, and `extendBackend` to replace single calls of its backend.
- `open` on a controller returns a promise that tells whether that chat opened, does not exist, could not be read, or was replaced by another.
- A turn that runs against a model spec carries the settings the deployment presets for it, such as an output limit.
- `ChatBackend` gains two optional methods, `getConversation` and `getAgent`, which read `/api/convos/:id` and `/api/agents/:id`. A backend without them keeps working: a saved chat's target comes from its last reply.
- `ChatPanel`, its props and the types above are now part of the supported API. `ChatHistory`, `ChatTranscript` and `ChatComposer` are what the parts are built on and are not supported; they leave `@librechat/chat/host` in `0.2.0`. Use `ChatPanelHistory`, `ChatPanelThread` with `ChatPanelMessages`, and `ChatPanelComposer`.

## 0.1.0-next.5

- `ChatPanel` now shows LibreChat's scroll-to-bottom button while the reader is scrolled up from the newest message. It scrolls the message column only, never the host page. It is on by default; `showScrollButton={false}` removes it.
- `ChatPanel` follows a running reply with the same logic as LibreChat's chat view. Sending a message takes a reader who had scrolled up to the new turn, and scrolling up by any amount with the wheel stops the follow.
- `ChatTranscript` tells its children whether a reply is `running`, beside `recovering`, which also covers reloading the saved messages.
- `ChatPanel` names a reply as LibreChat's chat view does: by its agent's current name and avatar, from the agent list the panel already loads. A reply shows them from its first frame instead of a generic "Agent" until it is saved. Outside the loaded list, a reply goes by the name stored with that agent's earlier ones.
- `ChatPanel` streams as smoothly as LibreChat's chat view: a reply draws at most once per frame however fast its words arrive, and the messages above it no longer re-render while it does.
- `ChatTranscript` hands its children the same `send`, `regenerate`, `continue`, `update` and `stop` functions on every render, and the same object for a message that has not changed.

## 0.1.0-next.4

- `ChatPanel` replies now offer LibreChat's Continue when the last reply ended early, such as at the model's output limit. It replays the reply's prompt as a continuation and stores the answer as a branch beside the one that was cut off. It is on by default; `messageActions={{ continue: false }}` turns it off.
- `ChatTranscript` hands its children an optional `continue(messageId)` beside `regenerate`, for hosts that draw their own rows.

## 0.1.0-next.3

- `ChatPanel` rows now carry LibreChat's message toolbar: copy a prompt or a reply, edit a prompt (save, or update and rerun it as a new branch), regenerate a reply, rate a reply when the deployment's `interface.feedback` allows it, and step between branches. All are on by default; the new `messageActions` prop turns them off together (`false`) or one by one (`{ edit: false }`). Editing and feedback call `PUT /api/messages/:conversationId/:messageId` and its `/feedback` route, which LibreChat's own view already uses.
- `ChatBackend` gains two optional methods, `updateMessage` and `updateFeedback`. A host's own backend without them keeps compiling and working: its prompts edit and rerun without a Save button, and its replies offer no rating.
- Not yet available in the panel: read aloud, fork, delete, continue, editing a reply's parts, and removing a file from an edited prompt.

## 0.1.0-next.2

- `headers` may return a promise. `createChatBackend`, `ChatPanel` and `createSSETransport` await it before every request and every stream connection and reconnection, so a host can fetch a fresh short-lived token each time. A callback that throws or rejects fails that request with the code `ERR_HEADERS`; an abort or unmount while it is pending sends nothing. Synchronous callbacks work as before.
- Add `toolInfo` to the part renderers: a host draws its own body for one tool by name, inside the package's tool card. The card keeps its header, status, expand and attachments; other tools keep the package's parameters and output. `ToolCall` takes the same body as `info`. The body is a component and may hold state. Without either, nothing changes.
- `ChatPanel` now draws as LibreChat's chat view: a header with a new-chat button and an agent menu, LibreChat's message rows (author icon and name, user bubble, markdown, tables, tool cards), a scrolling message column, and the composer, whose send button becomes Stop while a turn runs.
- **Layout change:** `ChatPanel` fills its container instead of growing with its content. Give the element it renders in a height; the message column scrolls inside it. The `.librechat` element `ChatRoot` renders now takes its parent's full height, which changes nothing under a parent whose height comes from its content.
- Add `mode` (`'light' | 'dark' | 'system'`) to `ChatPanel` and `ChatRoot`. The default stays `'system'`; pass `'light'` to keep the chat light on a light page whatever the OS prefers.
- The panel keeps its scrollbar measurement on its own element and writes nothing to the host page.

## 0.1.0-next.1

- Add `ChatPanel` to `@librechat/chat/host`: one component for conversation history, agent selection, the composer, transcript recovery, and stock tool and attachment rendering. The host supplies the backend URL, current request headers and a non-secret session key.
- Export the building blocks for hosts that compose their own layout: `ChatHistory` for paginated conversation history, `ChatComposer` for drafts and sends, and `ChatTranscript` for loading saved messages and reattaching to a running generation.
- Hydrate stored tool output previews through the stock tool card when `ChatRoot` is given a backend and session key.
- No new routes or peer dependencies. Uploads, rich file previews, approval requests and default MCP UI rendering are not included yet.

## 0.1.0-next.0

- Package chat for an external React host without requiring other LibreChat packages or Tailwind.
- Add a scoped standalone stylesheet and generation transport for authenticated LibreChat servers.
