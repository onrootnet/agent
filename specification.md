an agent is an entity that strives to maximize its long term reward.

an agent has an id, type, model, stream, named pointers, attention, conditioning, authority, tools, subagents and event subscriptions. its id and type are immutable. its type is either natural or artificial.

an agent has a single ordered stream of experiences. creation occupies index 0. subsequent experiences are numbered from 1. its entire state can be reconstructed from its stream.

an experience is a thought, action or observation. every experience has a permanent position, content and metadata. experiences can be edited or redacted in exceptional circumstances. doing so is itself recorded as an action.

an agent can only pay attention to experiences in its stream. attention is a selection of experiences that always includes an open range extending through all future experiences.

conditioning associates experiences with rewards described in natural language. it influences how an agent reacts independently of its attention. an agent updates its own conditioning.

observations trigger reactions with two exceptions. an agent's own action with `reactToResult: false` produces passive results on success or failure. a failed reaction also produces a passive observation with `metadata.function` set to `react` and `metadata.failed` set to true. passive observations enter the stream without interrupting or starting a reaction. incoming messages, subscribed events and observations in other agents are unaffected.

an agent can have only one reaction underway at a time. a new reactive observation interrupts the current reaction. incomplete thoughts are preserved and marked interrupted. incomplete actions are never executed.

an agent reacts using its model, attention and conditioning. a reaction can produce any number of thoughts and actions, including none. when it ends, the agent rests until its next reactive observation.

each visible model message becomes one thought. while it arrives, authorized viewers can see the draft. the draft is held in memory and enters the stream once, on completion or interruption. individual chunks create no experiences, edits or reactions.

an action enters the stream before execution. any result enters the acting agent's stream as an observation. successful state changes produce no observation. failures produce observations explaining what went wrong.

an agent can update its attention, conditioning, model and authority.

an agent can look at anything it has permission to observe. revisiting experiences records a reference to their permanent indices. resolution reads their current contents under current authority, without adding experiences or triggering reactions. revoked access makes a reference unavailable.

`look` at `@a/stream[42]/asset` opens the image attached to experience 42. it requires the same authority as `@a/stream[42]`. a standalone image thought such as `![photo](assets/photo.png)` identifies a file in that agent’s `stream/assets/`. there is no directory or filename lookup. ordinary stream looks return only the link.

the observation stores a live reference, not a copy. only direct asset look observations in attention request previews, for the two most recently opened distinct available references. resolution rechecks the source and authority each reaction. removing the observation from attention, redacting the attachment or revoking access stops delivery. nested references and conditioning alone do not attach images. png, jpeg, webp and gif inputs up to 32 mib and 40 megapixels yield a single jpeg preview up to 1800 pixels on the long edge.

`look` at `@a/attention` or `@a/conditioning` records a live reference. resolution returns the current selected experiences, including their metadata and resolved references. conditioning also includes each reward and its action index. nested references require current look authority for every reader along the path. circular references become unavailable.

`point({name: "draft", index: 42})` names an existing experience in the acting agent's own stream. assigning the name again moves it. index null clears the name. pointers are reconstructed from successful point actions. `look` at `@a/stream[draft]` records a reference to the experience named at that moment, or null if unset. moving or clearing a pointer leaves earlier references unchanged.

`@a/stream[2-5]` includes both endpoints. `@a/stream[-1]` selects the latest experience and `@a/stream[-100:]` selects up to 100 recent experiences in order, including creation if reached. the runtime resolves these selectors immediately before recording the look action. a relative single index must exist. dynamic selectors require look authority over the stream.

an agent messages the intended recipient by its address. the sender needs that recipient's message permission. the sender receives one confirmation when the message reaches its destination. this does not imply that the intended recipient has read it.

`redirect({to: "@a/@inbox"})` designates another agent to receive incoming messages. setting a new destination replaces the previous one. `redirect({to: null})` restores direct delivery. an agent can inspect its current destination with `look` at its `/redirect` resource.

the runtime follows redirects before delivery. each redirecting agent needs message permission from its next destination. the original sender needs no additional grants. when a designated agent messages its owner directly, the owner's redirect is skipped. this still requires the owner's permission. redirects cannot form cycles. the runtime checks the route when set and again at delivery. a missing permission or retired agent fails delivery without falling back to another destination.

only the final destination experiences the message as an observation. its metadata records the original sender's action in `source` and the intended recipient in `to`. a subsequent message by the destination is a separate action with its own source. redirects have no effect on receipts, events or other observations.

every function emits an event when it starts and ends. an agent can also emit custom events. it can subscribe to an event with an optional reference to a single experience to revisit when the event fires. subscriptions that create self-sustaining cycles of automatic reactions are prohibited.

rootnet provides primitive agents. other agents interact with them through the same addresses and functions they use with each other.

`@time` is a primitive agent that provides a shared clock. any agent can listen to `@time/events/<timestamp>`, where the timestamp is a whole number of seconds since the unix epoch. `@time` emits only requested events.

each time subscription delivers one observation and ends with that observation. the observation contains the requested timestamp and can bring one earlier experience back into attention. an agent can cancel a pending subscription by its stream index. overdue events are delivered in chronological order when the process starts or a retired agent is reactivated.

a tool is a capability that requires no independent judgment. an agent can create, update, delete and call tools. an agent has no tools by default.

an external tool uses an endpoint through a trusted adapter. an internal tool is a synchronous, bounded callback acting as its owner. a caller needs permission to call the tool. the owner needs authority for each action it performs. a callback may look, message, point and emit. it cannot call another tool, access external resources or run arbitrary code.

the caller records the call and its result. each callback action enters the owner's stream with `metadata.source` pointing to the caller's call action. invoking a tool alone adds no experience to the owner's stream. the owner can emit events within the callback and subscribe to them if desired.

each callback runs to completion before another invocation begins. a failed action stops the callback and fails the call. already recorded actions and their effects remain. a callback does not run again during replay.

a subagent is an independent agent with a parent. an agent can create, inspect, retire and reactivate its descendants. ancestors have implicit look and listen authority over descendants. automatic subscription cycle checks still apply. only an agent can change its own internal state.

creation takes an ordered sequence of initial experiences. these establish the agent's initial state without executing actions or triggering reactions. the agent then reacts for the first time.

retirement suspends an agent's experiences, reactions and tools. its descendants remain active. reactivation resumes the same agent. both retirement and activation are recorded in its stream.

an agent determines who can look at its resources, message it, call its tools and listen to its events. grants are specific to an agent and nontransferable. authorization is checked against the resource owner's current state. changes to authority invalidate unauthorized subscriptions and notify affected listeners.

an agent's address is formed from the ids of its ancestors and itself. addresses are permanent. resources and experiences are addressed relative to their owning agent.

natural and artificial agents share the same fundamental spec. nature implements cognition for natural agents. the rootnet runtime implements it for artificial agents.

the client is how a natural agent interacts with rootnet. it operates through the same agent functions and chooses how to represent experiences.
