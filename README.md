# Game Canvas

**A shared canvas where you and your AI agent make a game together.** It's a skill for Claude Code
(and other agents that read `SKILL.md`) that opens an infinite, node-based board next to your
game project. You both add to it, and every version of the game stays on it, playable.

![Game Canvas: notes, a sketch and two playable builds connected as nodes, with a reply from the agent](docs/canvas.jpg)

- **You** drop in images, video, audio and documents, write notes, connect ideas and comment on
  anything. The agent picks it up by itself.
- **The agent** reads all of it before it works, adds each playable build to the canvas, asks
  questions, and replies on the node you commented on.
- **Every version stays.** Builds are chained from one to the next, and you can press ▶ to play any of
  them right inside its node. Different directions become named branches with a stated purpose.

It runs on your computer. No account, no cloud, no `npm install`. Everything is saved in a
`gamecanvas/` folder inside your project.

## Install

You need [Node.js](https://nodejs.org) 18 or newer.

**macOS / Linux**

```bash
git clone https://github.com/DushiOne/gameCanvas.git ~/.claude/skills/game-canvas
```

**Windows (PowerShell)**

```powershell
git clone https://github.com/DushiOne/gameCanvas.git "$HOME\.claude\skills\game-canvas"
```

That installs it for all your projects. For a single project, clone into
`<project>/.claude/skills/game-canvas` instead. For another agent, use its own skills folder.
To update, run `git pull` in that folder.

## Start

Open Claude Code in your game's folder (an empty one is fine) and say:

> Let's make a game. Open the game canvas.

The agent starts the canvas, gives you a local address such as `http://localhost:4777`, and adds a first node.

## Using the canvas

| To do this | Do that |
|---|---|
| Add a note | Double-click empty space, or press **N** |
| Add files | Drag them in, paste, or use **Attach**: images, video, audio, PDF, text, code |
| Comment | Select a node and write in **Comments** |
| Connect two nodes | Drag the ● on a node's right edge onto another node |
| Edit | Double-click a title or text, or use the side panel |
| See an image bigger | Click it for a large preview, double-click it for full screen |
| Play a build | Press **▶ Play here** on its node |
| Name a branch | Select its first node, then **Start branch here** |
| Group nodes | Add a **Frame**. Dragging it moves what's inside |
| Tidy up | **Arrange** (bottom left, or **A**): builds read left to right, branches below. Select a few nodes first to arrange only those. Ctrl+Z undoes it |
| Pan and zoom | Drag empty space, use the mouse wheel. **F** fits everything |
| Select several | Shift + drag |
| Delete, undo a delete | Del, Ctrl+Z |
| Save or load a snapshot | **Save / Load**, or Ctrl+S |

### Talking to the agent

- **Your changes are sent automatically**, 4 seconds after a comment and 10 seconds after anything
  else. **Send to agent** sends them right away.
- **The top bar shows whether an agent is listening.** If none is, your changes are kept. Tell the agent
  "check the canvas" in chat.
- **Replies pop up as a card** and stay marked on the node until you click it.
- **Use one agent session per canvas.** Two sessions would take each other's updates.

## Where things are saved

```
your-game/
  gamecanvas/
    canvas.json     the canvas, saved on every change
    assets/         every file you or the agent added
    saves/          snapshots
    events.jsonl    history of changes, which the agent reads as news
```

Commit `canvas.json`, `assets/` and `saves/` if you want the canvas in your game's repo. You can ignore
`server.json`, `server.log` and `agent.json`: they only matter on your computer.

## Without an agent

The canvas also has a command line tool, the same one the agent uses. Run it from your game's folder:

```bash
node ~/.claude/skills/game-canvas/app/canvas.mjs start --open
node ~/.claude/skills/game-canvas/app/canvas.mjs help
node ~/.claude/skills/game-canvas/app/canvas.mjs stop
```

## Privacy and security

- The server only accepts connections from your own computer, and refuses requests from other websites.
- While it runs, it serves the files in your project folder to your own browser, so builds can be played.
- Builds and HTML files you open run as normal web pages with access to the canvas. Only add ones you trust.
- The canvas sends nothing anywhere. Your agent does read what's on it, so its provider's terms apply.

## What's inside

```
SKILL.md            what the agent is told to do
app/canvas.mjs      command line tool
app/server.mjs      local server
app/store.mjs       saving and loading
app/public/         the canvas page (layout.js is the Arrange logic)
```

Plain JavaScript, no dependencies and no build step.
