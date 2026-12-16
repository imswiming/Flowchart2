# Flowchart app

A static web app (no build step): `index.html` loads the scripts in order, each
adding to `FlowchartViewer.prototype` (`script.js` first, `actionlog.js` last).
Preview with the `flowchart-static` launch config (python http.server, port 8456).
The browser caches the scripts hard: after editing, re-fetch them with
`fetch(src, { cache: 'reload' })` before reloading, or old code keeps running.

## When the user reports a problem: read the action log first

`actionlog.js` records what the user does on the site: clicks (with the node's
name and Kanban id), shortcuts, renamed nodes, edited notes, undo / redo (with
node and board counts before and after), node deletes and moves, view switches,
and every error / `console.error`. One line per action:

    2026-12-16 08:45:05.545 [fnfml] action  delete keeping children: node "Tensioned structure" kanban=ck:z1 (2 children)

`[fnfml]` is the page visit (it changes on each reload). Where to find it:

1. **The 📁 Folder's `logs/actions-YYYY-MM-DD.log`**: written a few seconds after
   each action while a folder is connected (localfolder.js). The folder's path on
   the user's computer is in Claude's memory for this project, if they have one.
2. **A download**: ☰ More > "📜 Download action log" saves
   `flowchart-action-log-YYYY-MM-DD.txt` (the last 5000 actions) to the user's
   Downloads folder. Ask the user to do this if there's no folder log.
3. **In the browser**: `window.flowchartActionLog.text()` in the console.

For the state rather than the steps, ☰ More > "🐞 Copy debug log" (debuglog.js)
copies the app version, open view, recent console errors and the live data.

Read the lines just before the problem: which action, on which node, and what the
undo / redo counts did. Then reproduce those steps in the preview.
