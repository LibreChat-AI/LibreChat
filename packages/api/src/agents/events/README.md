# Items an agent has a chat follow

`subscribe.ts` holds `find_subscriptions`, `subscribe` and `unsubscribe`, which the `subscribe`
marker in an agent's `tools` stands for. With them an agent lists what this deployment can follow,
and has the chat it runs in follow a pull request or an issue.

- **What is stored.** One subscription for each person, agent and connection, marked
  `madeBy: 'agent'` and found again with `Subscriptions.adopt`, and one watch for each item and
  chat. The subscription holds what its owner controls: whether it is on, its tool access, and its
  limit per hour. The watch holds the item, its end, and the instructions and event types the agent
  gave. The subscription starts no chat of its own (`group.only`), so an event about an item that
  no chat follows starts nothing.
- **Who may follow what.** `person.ts` asks the provider with the account the person connected
  here, never as the app or the agent's author: once when they subscribe, and again before each
  turn. A yes is reused for `events.watch.accessTtlSeconds`. After a refusal the event starts no
  turn, and the watch shows why it waits until the person may see the item again.
- **What such a turn may do.** Read the event and answer in the chat, with the tools the person
  allowed: on the approval card, in the notice under an event, or in Automations. The agent names
  what it `needs`, which allows nothing. The choice is kept with the decision on the turn's job
  (`resolvedToolApprovals`) and never read from the call's arguments. It is stored as the
  subscription's grant, which all it follows shares; a watch with `tools: false` goes without.
- **Bots** reach a chat through the subscription, or through a watch whose card said so (`bots`).
- **Limits.** The stricter of the operator's (`endpoints.agents.subscribe`) and the agent's
  (`tool_options.subscribe.limits`) counts, and neither exceeds `events.watch` and `events.runs`.
  The operator's present limit per hour also holds for what was set up before it.
- **Approval** is that of the schedule tools (`agents/automations/approval.ts`).
- **A Slack or Discord chat** can list and stop, but not subscribe, whatever the operator allows:
  the answer to an event goes to the chat LibreChat keeps, not back to the channel.
- **An existing watch** that the person's own trigger governs is left as it is.
- **The `watch` and `unwatch` tools** leave such a subscription to `subscribe`, and an agent that
  holds `find_subscriptions` is not offered them, also where it may not subscribe.
- **Removing** the subscription in Automations ends its watches.

A provider can be followed once its `Provider` names what (`follows`) and its `watch` can find an
item for a connection (`find`) and for a person (`see`). The tools hold nothing about GitHub.
