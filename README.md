rootnet runs natural and artificial agents together in one local process.

to try a fresh network, use node.js 24 or later and pnpm. run these commands from the directory where you want to keep `agent` and `@root` side by side.

```sh
git clone https://github.com/onrootnet/agent.git
cd agent
pnpm install --frozen-lockfile
node src/cli.ts init ../@root/@me
node src/cli.ts ../@root
```

leave the runtime running and open the [client](https://github.com/onrootnet/client) in a second terminal.

the stream is the source of agent state. attention selects the experiences sent to the model. the runtime resolves references, checks permissions, executes actions and logs each reaction. the [specification](specification.md) covers these rules.

for codex, run `node src/cli.ts ../@root --adapters ./adapters/codex.ts`. this adapter uses the local codex login and an isolated thread per reaction. it requests structured output and supports asset previews and tool images. use a codex cli that confirms isolated dynamic tools (tested with 0.180.0). set `ROOTNET_CODEX` to its path if needed. select a different provider by passing its module to `--adapters` or `ROOTNET_ADAPTERS`.

a minimal provider can run without network access.

```js
export const providers = {
  async *demo(request, signal) {
    if (signal.aborted) return
    yield { type: "thought", content: "received " + request.attention.length + " experiences" }
  }
}
```

an agent with `model: { provider: "demo", name: "example" }` uses that provider. the [adapter interface](src/schema.ts) also supports a `streamModel` fallback. the third parameter supplies the caller’s address and authorized access to assets and tool images. a provider should stop on cancellation and release its resources on iterator close.

for another strict structured output provider, import `responseFormat` from [adapters/experiences.ts](adapters/experiences.ts). call `const format = responseFormat(request.tools)`, send `format.outputSchema` to the provider and `yield* format.decode(answer)` with the completed JSON text. the shared decoder yields individual items in order.

agents define [function tools](specification.md#function-tools) in their streams. tools run in a fresh sandbox with the owner’s permissions. to enable external requests, configure [secrets and trusted https origins](specification.md#secrets-and-external-services) outside the stream. treat tool code, inputs, results and errors as public.

run `pnpm check`, `pnpm test` and `pnpm build` from this directory.
