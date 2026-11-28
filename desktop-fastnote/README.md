# Flowchart fast note - desktop (Windows)

Press **Ctrl+Alt+N** (or the floating button) in any program, type a note, pick the tab and heading it goes under, and it lands in your flowchart notes - each line as a checklist item, like the phone's fast note.

## Install
1. Install Node.js (https://nodejs.org) if you don't have it.
2. Double-click **`install.cmd`** (it keeps its window open; if Windows warns about an unknown publisher choose More info > Run anyway). It copies the app to `%LOCALAPPDATA%\FlowchartFastNote` (not Google Drive - `node_modules` can't live there), downloads Electron and adds a Start Menu shortcut. Run it again to update.
3. Start **Flowchart fast note** from the Start Menu. First run asks for the **Project URL** and **anon key** (website: Cloud Sync > Advanced) and your **email** - it emails a code, the same as the website.
4. Tray icon (bottom right) > **Start with Windows** to keep it running.

## How it works
- The app appends each note to a small *inbox* row on your account. Any open copy of the website takes notes out of the inbox and puts them in the chosen tab (a few seconds; if no copy is open, they wait). Offline, the app queues notes and sends them later.
- The website publishes your note tabs and headings (of the flowchart that is open, plus Global notes) for the app to choose from - so open the website once, signed in, before the first note.
- A note for a tab of a flowchart that isn't open waits in the inbox until that flowchart is open somewhere.

## Favourites per program
The app notes which program was in front when you pressed the hotkey (shown at the top: "Note for Visual Studio Code - file.js"). **Add favourite for <program>** keeps the current tab + heading for that program; next time you press the hotkey from it, its favourites are shown first and the last tab/heading you used *for that program* is preselected. Favourites from the website show too (dashed).

## Notes
- The floating button never steals focus, so the program stays in front; drag it to move it. Hide it from the tray menu.
- If Ctrl+Alt+N is taken by another program, change `hotkey` in `%APPDATA%\flowchart-fast-note\settings.json`.
- `npm test` (in this folder, after install) checks the sign-in and inbox code against a pretend server.
