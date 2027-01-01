an agent has an address, a stream and attention. its creation observation at index zero supplies an id, a type and a model. natural agents have a null model. artificial agents can also have a null model. they can receive messages, own tools and accumulate experiences without reacting.

each line in `stream/lines.jsonl` is a thought, action or observation with content and timestamped metadata. indices are zero-based and permanent. opening a tree rebuilds state from the stream. replay never executes recorded actions. overdue timers can fire after replay.

streams are append-only. to correct a saved experience, append a new one. historical `editExperience` actions are readable but cannot be submitted or used in new seeds. old streams already contain the saved content; replay neither reapplies edits nor rewrites the file.

`/api/events` streams the natural agent’s cursor. a POST can subscribe to an agent’s `experience/end`. on GET or POST, `activity` names a direct child whose `react/start` and `react/end` events to subscribe to. the initial cursor is followed by the requested activity state (`active`, `idle` or `offline`). subsequent events are observations in the natural agent’s stream.

connections share subscriptions. the host marks its own `listen` actions with `metadata.temporary` and records `unlisten` when the last connection using one closes or on restart after an unclean shutdown. independently created subscriptions remain open.

`POST /api/thought` and `POST /api/action` accept an optional `expectedIndex` query parameter. if the next index differs, the host returns 409 without appending or executing the request.

attention defaults to `[[0, null]]`. `updateAttention` accepts indices, named pointers and inclusive ranges in the supplied order, including repetitions. one final `[start, null]` includes later entries. in a model’s `updateAttention`, numeric indices and closed ranges must precede the current `react` marker. the open range can start at that marker or earlier, so it includes everything received during the reaction.

`updatePointer` names a nonempty selection of existing indices, closed ranges and other defined pointers. names expand in place using their current definitions. cycles are rejected. `selection: null` deletes a pointer only when neither attention nor another current pointer names it. rejected updates leave the previous definition in place. metadata maps each name to its defining action index. old `point` actions replay as single-index definitions or clears without rewriting history.

```jsonl
{"function":"updatePointer","args":{"name":"plan","selection":[[3,5],2]}}
{"function":"updatePointer","args":{"name":"work","selection":["plan",8]}}
{"function":"updateAttention","args":["work",[14,null]]}
```

`/attention` and `/pointers/name` return unexpanded selections. here, `/attention` returns `["work",[14,null]]` and `/pointers/work` returns `["plan",8]`. model requests still resolve attention, including local revisits.

a direct `look` checks access and captures the result before appending the action. the observation’s `content` holds that snapshot. anyone who can read the observation can read the snapshot, including nested snapshots, without gaining access to the original source. later changes, removal or revocation do not affect it. historical references remain unchanged and inert.

an agent address gives a profile. append `/stream` for length, `/tools` or `/tools/name` for definitions, `/authority` for grants, `/subagents` for child addresses, or `/subscriptions` for listeners.

`/stream[...]` returns indexed entries. list indices, inclusive ranges and pointer names separated by commas without spaces. pointers expand recursively in place, preserving order and repetitions. in the example, `/stream[1-2,work,3]` selects 1, 2, 3, 4, 5, 2, 8 and 3. a missing pointer returns null for the entire lookup. `/stream[-1]` selects the last entry and `/stream[-10:]` selects up to the last ten; these relative forms stand alone.

stream selections and attention each have a 64 MiB budget, counting each selected or revisited line every time it occurs. direct look results are limited to 64 MiB of utf-8 json and depth 96. if adding the observation would exceed a modeled agent’s attention budget, the look fails instead of saving the snapshot.

`/stream[4]/asset` requires access to the entry and a host asset adapter. it records `{name}` and `metadata.assetTarget`, not image bytes. previews of direct asset observations require current access and a matching name.

an active agent with a model reacts on creation and on reactive observations. reactive observations received before the next reaction starts share that reaction. `updateModel` replaces the model or sets it to null. the runtime writes a `react` action when a reaction starts. the input ends immediately before this marker. `react` is reserved for the runtime.

the adapter receives the selected model, resolved attention and function schemas. schemas define valid output. only field formats not expressed structurally have descriptions. all rootnet guidance on judgment belongs in attention. codex requests one structured response with no native tools. the shared response format allows zero or more thoughts and actions in order. only the runtime supplies observations, metadata and reaction markers.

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

only the final recipient gets the message observation. `metadata.source` points to the original action and `metadata.to` names the intended recipient. only a fallback message observation includes `metadata.redirectFailed: true`. a successful `message` action gives the sender one `delivered` result with `metadata.deliveredTo` naming the final recipient. only redirected deliveries include `metadata.via` on both observations, listing redirecting addresses in order.

`emit` sends a custom event. `listen` subscribes to `@agent/events/name`, a function boundary (`@agent/events/function/start` or `@agent/events/function/end`) or a one-shot timer (`@time/events/<unix seconds>`). delivery records an observation immediately and schedules a reaction without interrupting the current one unless `interrupt: true`. `revisitExperienceAt` optionally names an existing index in the listener’s stream to resolve with the observation.

`unlisten` takes the subscription index. when the last path to an event is revoked, active listeners lose that subscription, even if an intermediary revoked access. restoring access does not recreate removed subscriptions.

`createSubagent` takes an ordered array of initial experiences beginning with an artificial creation observation. seed actions establish local state without dispatching effects. `retireSubagent` suspends the target descendant. `activateSubagent` resumes it. `@root` groups independent trees and confers no authority.

## function tools

`createTool` and `updateTool` take the same complete definition. creation requires a new id; replacement requires an existing id. `deleteTool` takes only `{id}`. metadata maps each current id to its defining action index. historical endpoints, synchronous callbacks and index-based mutations remain readable but install no tools. use `createTool` to restore a retired endpoint’s name. review existing grants first: they follow the address, not the definition.

```json
{
  "function": "createTool",
  "args": {
    "id": "count",
    "description": "count experiences in @me’s stream",
    "input": {"type": "object", "additionalProperties": false},
    "output": {"type": "integer", "minimum": 0},
    "execute": "async self => (await self.look({target: '@me/stream'})).length"
  }
}
```

`call({tool: "@owner/tools/name", input})` requires call access and an active owner. the caller’s stream records only the top-level `call` action and its final json result or failure. each invocation runs the selected definition in a fresh QuickJS sandbox. `execute` is a javascript function expression beginning with `async`, called as `(self, input)`. no host files, modules, process environment or network are available except through the interfaces below.

`input` and `output` are json schema objects (draft-07 by default; set `$schema` to `https://json-schema.org/draft/2020-12/schema` for 2020-12). both compile at invocation before any effects. no external loading, asynchronous schemas or format checks. invalid input prevents execution. invalid output or an uncaught exception fails the call without undoing effects.

`self` acts as the tool owner, not the caller. `await self.look({target})` returns the same data as a direct `look`, `self.message({to, message})` resolves to `"delivered"`, `self.emit({event, payload})` to null and `self.call({tool, input})` to the nested result. each request uses current owner permissions. failures reject and can be caught. internal requests, including nested calls, produce no action or result entries and no function boundary events.

messages and explicit events still reach recipients normally. for tool deliveries, `metadata.source` points to the original top-level `call`, even across owners. `metadata.from` names the executing tool owner for messages, including after redirects. `metadata.event` gives the full event address for events.

await all required work. settlement discards queued work and cancels outstanding requests where possible. interruption of a model reaction does not cancel a launched tool. retiring the owner or stopping the runtime aborts its invocations.

up to eight invocations run concurrently per runtime. a top-level call and its descendants share a 3,700 second deadline, a maximum depth of four including the first call and 64 requests (actions and fetches). each invocation allows eight outstanding requests, five seconds of active worker time excluding waits and 96 MiB of wasm memory. each json message is limited to 8 MiB utf-8, depth 64 and 100,000 values. requests dispatched together share the byte and value limits. queued replies share a 16 MiB limit.

## secrets and external services

when opening a tree, rootnet reads `.rootnet.secrets.json` beside the root agent’s `stream/` directory, one file per member of `@root`. use a regular file owned by the running user, mode `0600`, without links. keep it out of version control, streams and model inputs. a missing file means no secrets. invalid files prevent startup. restart to reload.

```json
{
  "COMPUTER_KEY": {
    "value": "<raw-token>",
    "agents": ["@me/@assistant"],
    "origin": "https://computer.example.com"
  }
}
```

names match `[A-Za-z_][A-Za-z_0-9]*` except `__proto__`. each entry has exactly these three fields: a nonempty visible ascii value without spaces, a nonempty list of exact owner addresses (no inheritance) and a canonical https origin without a trailing slash, path or default port. `self.env.NAME` is an opaque reference. the host inserts the value only for that owner and origin in `Authorization` or `X-API-Key` (case insensitive), either raw or prefixed with `Bearer `. never interpolate a reference into a string.

```js
async (self, input) => {
  const response = await fetch('https://computer.example.com/run', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: ['Bearer ', self.env.COMPUTER_KEY]
    },
    body: JSON.stringify(input)
  })
  if (!response.ok) throw Error('computer request failed: ' + response.status)
  return await response.json()
}
```

`fetch(url, {method, headers, body})` is a host-mediated https request, not a rootnet action. even without credentials, the origin must be configured for the owner. use a trusted tls certificate. methods are GET (default), HEAD, POST, PUT, PATCH and DELETE. headers are a name-to-value object. ordinary values are printable ascii strings. the optional body is a string, not allowed for GET or HEAD. rootnet rejects url credentials, does not follow redirects or send ambient cookies, and does not expose response headers. responses expose `status`, `ok` (2xx), `text()` and `json()`. send uncompressed utf-8 within the message limits. transport failures reject; non-2xx responses do not.

the service runs independently and receives exactly the request the function constructs. no automatic caller, target or input envelope is added. authenticate the credential, not identity claims in the request. restrict operations and validate inputs at the service. use separate origins and narrowly scoped credentials for different privileges. any tool the authorized owner defines can use that credential anywhere on that origin. never return sensitive data, including in errors. rootnet rejects literal echoes of supplied secret values in response bodies but cannot prevent a service from disclosing transformed credentials or other private data.

for optional image previews, a tool can return `{imageId}`. a trusted provider module can export `toolImage(tool, id, caller, target)` returning a jpeg buffer or undefined. check the exact tool address, caller and image authorization before serving bytes. no image service is contacted by default.
