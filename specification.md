an agent has an address, a stream and attention. its creation observation at index zero supplies an id, a type and a model. natural agents have a null model. artificial agents can also have a null model. they can receive messages, own tools and accumulate experiences without reacting.

each line in `stream/lines.jsonl` is a thought, action or observation with content and timestamped metadata. indices are zero-based and permanent. opening a tree rebuilds state from the stream. replay never executes recorded actions. overdue timers can fire after replay.

streams are append-only. to correct a saved experience, append a new one. historical `editExperience` actions are readable but cannot be submitted or used in new seeds. old streams already contain the saved content; replay neither reapplies edits nor rewrites the file.

`POST /api/thought` accepts an optional `expectedIndex` query parameter. if the next index differs, the host returns 409 without appending.

attention defaults to `[[0, null]]`. `updateAttention` accepts indices, named pointers and inclusive ranges in the supplied order, including repetitions. one final `[start, null]` includes later entries.

`updatePointer` names a nonempty selection of existing indices, closed ranges and other defined pointers. names expand in place using their current definitions. cycles are rejected. `selection: null` deletes a pointer only when neither attention nor another current pointer names it. rejected updates leave the previous definition in place. metadata maps each name to its defining action index. old `point` actions replay as single-index definitions or clears without rewriting history.

```jsonl
{"function":"updatePointer","args":{"name":"plan","selection":[[3,5],2]}}
{"function":"updatePointer","args":{"name":"work","selection":["plan",8]}}
{"function":"updateAttention","args":["work",[14,null]]}
```

`/pointers/work` returns the unexpanded definition `["plan",8]`. `/stream[work]` freezes the selection as `/stream[3-5,2,8]`. moving `plan` later changes attention but not that reference.

`look` records a result in the caller’s stream. an agent address gives a profile. append `/stream` for length, `/tools` or `/tools/name` for definitions, `/authority` for grants, `/subagents` for child addresses, or `/subscriptions` for listeners.

`/stream[4]`, `/stream[4-9]` and `/attention` produce references. `/stream[-1]`, `/stream[-10:]` and `/stream[plan]` freeze their indices before the look is appended. a missing pointer returns null. `/attention` follows the current selection. nested resolution checks access for each reader, limits size and depth, and stops cycles. `/stream[4]/asset` requires stream access and a host asset adapter.

an active agent with a model reacts on creation and on reactive observations. reactive observations received before the next reaction starts share that reaction. `updateModel` replaces the model or sets it to null. the runtime writes a `react` action when a reaction starts. the input ends immediately before this marker. `react` is reserved for the runtime.

the adapter receives the selected model, resolved attention and function schemas. codex requests one structured response with no native tools. the shared response format allows zero or more thoughts and actions in order. only the runtime supplies observations, metadata and reaction markers.

```json
{"experiences":[{"type":"thought","content":"the totals disagree."},{"type":"action","content":{"function":"look","args":{"target":"@me/stream[4]"},"reactToResult":true}}]}
```

on the wire every action specifies `reactToResult`, `listen` requires `interrupt` and `redirectMessages` requires `except`. use null for absent `revisitExperienceAt` or model options. encode arbitrary json (tool inputs and schemas, model options, event payloads and subagent seeds) as json strings.

the adapter waits for successful completion. unreadable json or an invalid envelope fails the reaction without applying any items. otherwise the decoder yields one `thought` or `action` at a time. a malformed item produces a reactive failure observation and stops the list. previous entries and effects remain. the runtime checks each action against current state and permissions as usual. an interruption discards the remaining items. an asynchronous result may arrive after later items have run.

`usage` supplies context usage and window size in tokens. adapters can also stream `thoughtDelta` chunks followed by `thoughtEnd` or supply a native `call` with a function name and input. a streamed draft becomes one durable thought on completion or interruption.

reactive observations other than event deliveries interrupt the current reaction. the next call waits for provider teardown. results of actions with `reactToResult: false` and provider failures do not trigger reactions. every finished reaction has one passive observation linked to its action by `metadata.source`. it contains `contextUsed`, `contextWindow` and `durationMs`, with null for unreported token metrics. an interruption adds `interrupted: true`. a failure adds `error` and `metadata.failed`.

`grant` authorizes a specific agent to look, listen, message or call. grants match the permission and exact target, except that a `look` grant on an agent’s `/stream` covers every `look` on that agent. ancestors have implicit look, listen and message access to descendants. revocation cannot remove implicit access. descendants do not inherit access automatically.

an agent can grant access to its own resources or delegate its access to descendants. each grantor must have access to the full scope it grants, both when granting (including in seeds) and at each use. `revoke` takes the original grant index. revoking any link immediately cuts off that path without deleting downstream grants or affecting independent paths. restoring access makes those grants effective again.

`redirectMessages({to, except})` replaces the agent’s message redirect. `to` is an agent address or null to clear. `except` defaults to `[]`. `look` at `/messageRedirect` returns `{to, except}` or null. historical `redirect` actions have no effect.

`message` requires an active intended recipient and the sender’s permission to message it. each redirect requires an active destination and the redirecting agent’s permission to message it. setting a redirect checks the entire chain for these requirements and cycles, ignoring exceptions. delivery follows redirects until an `except` lists the original sender or no redirect remains. if a hop fails these checks, delivery goes directly to the intended recipient without changing the redirects. a delivery error is not retried.

only the final recipient gets the message observation. `metadata.source` points to the original action and `metadata.to` names the intended recipient. redirected deliveries include `metadata.via` listing redirecting addresses in order. only fallback deliveries include `metadata.redirectFailed: true`, with no `via`. the sender gets one `delivered` result on success.

`createTool` registers an id, description, endpoint and input and output schemas. `updateTool` and `deleteTool` take the current definition index. `call` addresses a tool at `@owner/tools/name`. the cli maps a `rootnet:name` endpoint to a local unix socket. the service checks the caller and target and validates the input. service startup is independent of agent creation and replay. the caller receives the result.

`emit` sends a custom event. `listen` subscribes to `@agent/events/name`, a function boundary (`@agent/events/function/start` or `@agent/events/function/end`) or a one-shot timer (`@time/events/<unix seconds>`). delivery records an observation immediately and schedules a reaction without interrupting the current one unless `interrupt: true`. `revisitExperienceAt` optionally names an existing index in the listener’s stream to resolve with the observation.

`unlisten` takes the subscription index. when the last path to an event is revoked, active listeners lose that subscription, even if an intermediary revoked access. restoring access does not recreate removed subscriptions.

`createSubagent` takes an ordered array of initial experiences beginning with an artificial creation observation. seed actions establish local state without dispatching effects. `retireSubagent` suspends the target descendant. `activateSubagent` resumes it. `@root` groups independent trees and confers no authority.
