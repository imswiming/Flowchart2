# Flowchart fast note - desktop (Windows)

Press **Ctrl+Alt+N** (or the floating button) in any program, type a note, pick the tab and heading it goes under, and press **Enter**: it lands in your flowchart notes - each line as a checklist item, like the phone's fast note. **Shift+Enter** starts a new line (a new item); **Esc** cancels. You can also **paste pictures** (Ctrl+V, e.g. a screenshot): they show as small thumbnails under the text (click the x on one to remove it), are shrunk to at most 1600 px, and go into the note after the text. A picture on its own, with no text, is fine too (up to 8 pictures per note).

## Install
1. Install Node.js (https://nodejs.org) if you don't have it.
2. Double-click **`install.cmd`** (it keeps its window open; if Windows warns about an unknown publisher choose More info > Run anyway). It copies the app to `%LOCALAPPDATA%\FlowchartFastNote` (not Google Drive - `node_modules` can't live there), downloads Electron and adds a Start Menu shortcut. Run it again to update.
3. Start **Flowchart fast note** from the Start Menu. First run asks for the same three things as the website's Cloud Sync menu: **Project URL**, **key** and **Sync ID**. No sign-in.
4. Tray icon (bottom right) > **Start with Windows** to keep it running.

## How it works
- The app appends each note to a small *inbox* row stored under your Sync ID. Any open copy of the website takes notes out of the inbox and puts them in the chosen tab (a few seconds; if no copy is open, they wait). Offline, the app queues notes and sends them later.
- The website publishes your note tabs and headings (of the flowchart that is open, plus Global notes) for the app to choose from - so open the website once, on that Sync ID, before the first note.
- A note for a tab of a flowchart that isn't open waits in the inbox until that flowchart is open somewhere.

## Choosing the tab and heading
The two pick lists open **inside the box** (not as a system drop-down), so they can never run off the bottom of the screen: the box grows to fit and is kept on the screen, and a long list scrolls. Click an entry, or use the arrow keys and Enter; typing letters jumps to the first entry that starts with them; Esc closes the list (a second Esc closes the box).

## The note above the box
Above the text box the box shows the chosen tab's note as it is on the website (with small copies of its pictures), so you can see where the note goes. Click a heading in it to put the note under that heading. What you type and the pictures you paste show in it, at the spot they will go; a note you've sent shows as waiting until the website has added it (a few seconds, while the website is open somewhere). The website shares the notes for this every time one changes.

## Favourites per program
The app notes which program was in front when you opened the box (shown at the top: "Note for Visual Studio Code - file.js"). Every program has **its own** favourites and **its own** remembered choice - nothing is shared between programs.
- **Add favourite for <program>** keeps the current tab + heading for that program; its favourites show as chips (x deletes one). Favourites made on the phone are not shown here.
- **Starting choice:** the box opens on the tab and heading you last **chose** for that program - choosing a favourite chip, or picking a tab or heading from the lists, counts, even if you never added a note. A program you haven't chosen anything for yet starts on its first favourite. A program with neither starts on the last choice made anywhere.
- So coming back to a program later (even days later, even on another PC) starts where you left off for it.

## Bottom corner mode
Tray menu (or right-click the button) > **Bottom corner mode**. Rest the mouse in the **bottom-right corner of the right-hand monitor**, or the **bottom-left corner of the left-hand monitor** (with more than two monitors, the two outer corners), for a quarter of a second and the note box opens in that corner with the cursor already in the text. Type (or paste a picture) and press **Enter** to add the note - to the tab and heading last used for the program that was in front. **Esc** or Cancel closes the box without adding anything (move out of the corner and back in to open it again). Moving the mouse away does **not** add the note: it only closes the box if nothing has been typed or pasted into it yet, and it stays open while the mouse is near the corner or over the box. With **one monitor**, tray menu > *Corner when there is one monitor* picks bottom right (default), bottom left or both. Windows' own "peek at desktop" button sits at the bottom-right corner of the taskbar; if that gets in the way, turn off *Taskbar settings > Select the far corner of the taskbar to show the desktop*.

## The same on every PC
Everything you set up in the app follows your Sync ID, so a second PC (signed in with the same three values) looks and works the same: the favourites for each program (so a favourite made in VS Code on one PC is there when you focus VS Code on another), the choice last made for each program, whether the floating button is shown, "show only when the mouse is near" and its distance, and the corner mode with its single-monitor corner. Two PCs changing things at once are merged, not overwritten: favourites from both are kept, a deleted one stays deleted everywhere, and for a plain setting the newest change wins. Stays on each PC: the connection itself, the button's position on the screen, the hotkey and the queue of notes not yet sent. Programs are matched by their exe name (e.g. `code.exe`).

## Notes
- **Show only when the mouse is near** (tray menu, or right-click the button): the button is invisible until the pointer comes within a radius of it, fades in as you get close and out again as you leave. The circle is centred on the button, so it moves when you drag the button. Tray menu > *How near* picks 150, 300 (default) or 500 px. While it is invisible, clicks go straight through to whatever is underneath.
- The floating button never steals focus, so the program stays in front; drag it to move it. Hide it from the tray menu.
- If Ctrl+Alt+N is taken by another program, change `hotkey` in `%APPDATA%\flowchart-fast-note\settings.json`.
- `npm test` (in this folder, after install) checks the inbox, the settings sync between two PCs and the hover maths against a pretend server.
