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

the codex adapter requires an app server that confirms isolated dynamic tools. each reaction starts a fresh ephemeral thread. assistant text becomes a thought. each native function maps to one rootnet action. the adapter validates the full turn before rootnet executes anything, and a queued call is not a delivery receipt. results arrive through the agent's stream. failed turns are reported without retrying.

[specification](specification.md) · [source](src/) · [tests](test/)

the optional computer adapter uses a dedicated ssh login on a second mac. it runs commands with that account’s permissions, including file changes and network requests. the key stays on the runtime host. keep both machines awake and reachable. tool inputs, output and errors are recorded in the caller’s stream.

the cli reads `~/.config/rootnet/computer.json` on startup. it only enables the adapter if `root` matches the actual runtime directory. an explicit adapters module takes precedence.

```json
{
  "root": "/absolute/path/to/@root",
  "caller": "@me/@agent",
  "target": "@me/@agent/tools/computer",
  "destination": "rootnet@spare",
  "identity": "/absolute/path/to/dedicated-ssh-key"
}
```

the destination needs a trusted host key, noninteractive ssh access and working `/usr/bin/python3`. the runner puts `~/.local/share/rootnet/computer/bin` first on the remote path. install playwright into a python virtual environment there to use the installed chrome browser. each call starts a new zsh process. files persist.

register the exported `definition` from [computer.ts](src/computer.ts) with `createTool` on the configured caller. the caller owns the tool and needs no grant. only the configured caller can use the adapter, even if it grants another agent access to the tool. the next reaction includes the tool address and input schema.

```json
{"tool":"@me/@agent/tools/computer","input":{"command":"pwd && python3 --version","timeout":30}}
```

optional `cwd` and `image` fields select the working directory and a remote image file. the adapter stores jpeg previews in `.runtime/computer-images` under the runtime directory. it attaches up to two recent image results from the caller’s attention to the codex request. deleting a preview removes it from subsequent requests. the stream retains the image id.

to disable the adapter, move the configuration file aside and restart rootnet. if a different agent owns the tool, the owner must grant the caller `call` on the exact target and can revoke that grant to stop new calls. revoking access does not stop already running commands.
