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

model providers and executable tools live outside this package. pass a trusted module with `--adapters /path/to/adapter.mjs` or `ROOTNET_ADAPTERS`. a minimal provider can run without network access.

```js
export const providers = {
  async *demo(request, signal) {
    if (signal.aborted) return
    yield { type: "thoughtDelta", text: "received " + request.attention.length + " experiences" }
    yield { type: "thoughtEnd" }
  }
}
```

an agent with `model: { provider: "demo", name: "example" }` uses that provider. the [adapter interface](src/schema.ts) also supports a `streamModel` fallback. the optional third parameter supplies the caller’s address, authorized asset lookup and tool access checks. a provider should stop on cancellation and release its resources on iterator close.

a host can export `callTool(tool, input, caller, target)` to handle authorized calls. check that the target, caller and endpoint match the intended operation. tool arguments, results and errors can appear in streams.

run `pnpm check`, `pnpm test` and `pnpm build` from this directory.
