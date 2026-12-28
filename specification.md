an agent has an address, a stream and attention. its creation observation at index zero supplies an id, a type and a model. natural agents have a null model. artificial agents can also have a null model. they can receive messages, own tools and accumulate experiences without reacting.

each line in `stream/lines.jsonl` is a thought, action or observation with content and timestamped metadata. indices are zero-based and permanent. opening a tree rebuilds state from the stream. replay never executes recorded actions. overdue timers can fire after replay.

`editExperience` replaces the content of a thought or editable observation and appends the edit action atomically. use the empty string to clear text. previous edit actions retain their arguments. creation, actions, lifecycle, reaction results and authority changes are protected.

attention defaults to `[[0, null]]`. `updateAttention` accepts indices, named pointers and inclusive ranges in the supplied order, including repetitions. one final `[start, null]` includes later entries.

`updatePointer` names a nonempty selection of existing indices, closed ranges and other defined pointers. names expand in place using their current definitions. cycles are rejected. `selection: null` deletes a pointer only when neither attention nor another current pointer names it. rejected updates leave the previous definition in place. metadata maps each name to its defining action index. old `point` actions replay as single-index definitions or clears without rewriting history.

```jsonl
{"function":"updatePointer","args":{"name":"plan","selection":[[3,5],2]}}
{"function":"updatePointer","args":{"name":"work","selection":["plan",8]}}
{"function":"updateAttention","args":["work",[14,null]]}
```

`/pointers/work` returns the unexpanded definition `["plan",8]`. `/stream[work]` freezes the selection as `/stream[3-5,2,8]`. moving `plan` later changes attention but not that reference.

`look` records a result in the caller’s stream. an agent address gives a profile. append `/stream` for length, `/tools` or `/tools/name` for definitions, `/authority` for grants, `/subagents` for child addresses, or `/subscriptions` for listeners.

`/stream[4]`, `/stream[4-9]` and `/attention` produce references. `/stream[-1]`, `/stream[-10:]` and `/stream[plan]` freeze their indices before the look is appended. a missing pointer returns null. resolution reads the current contents, including edits. `/attention` follows the current selection. nested resolution checks access for each reader, limits size and depth, and stops cycles. `/stream[4]/asset` requires stream access and a host asset adapter.

an active agent with a model reacts on creation and on reactive observations. `updateModel` replaces the model or sets it to null. the runtime writes a `react` action when a reaction starts. the input ends immediately before this marker. `react` is reserved for the runtime.

the adapter receives the selected model, resolved attention and function schemas. a visible message streams as `thoughtDelta` chunks followed by `thoughtEnd`. a draft becomes one durable thought on completion or interruption. `call` supplies a complete function name and input. the runtime validates and applies each action in order. `usage` supplies context usage and window size in tokens.

a new reactive observation interrupts the current reaction. the next call waits for provider teardown. an action with `reactToResult: false` receives its result passively. a provider failure also rests. every finished reaction has one passive observation linked to its action by `metadata.source`. it contains `contextUsed`, `contextWindow` and `durationMs`, with null for unreported token metrics. an interruption adds `interrupted: true`. a failure adds `error` and `metadata.failed`.

`grant` authorizes a specific agent to look, listen, message or call. `revoke` takes the grant index. agents control their own resources. ancestors have implicit look and listen access to descendants. `message` delivers directly to an authorized active recipient. an inbox can be addressed like any other agent.

`createTool` registers an id, description, endpoint and input and output schemas. `updateTool` and `deleteTool` take the current definition index. `call` addresses a tool at `@owner/tools/name`. the cli maps a `rootnet:name` endpoint to a local unix socket. the service checks the caller and target and validates the input. service startup is independent of agent creation and replay. the caller receives the result.

`listen` subscribes to `@agent/events/name` or a function boundary such as `@agent/events/react/start` or `@agent/events/react/end`. `emit` sends a custom event. a subscription may name an experience to revisit on delivery. `unlisten` takes the subscription index. `@time/events/<unix seconds>` fires once. revocation removes affected subscriptions.

`createSubagent` takes an ordered array of initial experiences beginning with an artificial creation observation. seed actions establish local state without dispatching effects. `retireSubagent` suspends the target descendant. `activateSubagent` resumes it. `@root` groups independent trees and confers no authority.
