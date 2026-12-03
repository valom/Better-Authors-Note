# Better Author's Note

A SillyTavern extension for author's notes that you can save, reuse and scope, and that can turn themselves off.

## What it does

- **Any number of notes at once.** Each one has its own text, placement, depth, role and interval.
- **Three scopes:**
  - **Global** notes go into every chat.
  - **This card** notes are saved inside the character card (`data.extensions.better_authors_note`), so they follow the character into every chat and travel with exported cards.
  - **This chat** notes stay in the chat they were made in.
  
  Move a note between scopes with one click in its editor.
- **Message limits.** Set a note to stop by itself after N AI replies. Uses are counted per chat, so a limited global note gets its own count in each chat. Swipes, regenerations, continues, impersonations and background (quiet) generations don't count. **Reset count** starts it over.
- **Library.** Save any note to your library and add it to a global, card or chat scope later.
- **Navigation.** The sidebar shows *Active here* (everything that applies to the open chat), each scope, and the library, plus search. Every note shows its status, such as "Fires next reply", "Waits 2 more user messages", "3 of 5 left" or "Used up".
- **Preview** shows exactly which text the next reply will get, and where, with macros filled in.
- **Import built-in note** copies the chat's normal Author's Note into a chat note.
- **Export / Import** of global and library notes as JSON, from the extension settings.

When several notes share a placement, they're joined in the order global, card, chat. The most specific note ends up closest to the reply.

## Install

In SillyTavern, open **Extensions → Install extension** and paste:

```
https://github.com/valom/Better-Authors-Note
```

## Use

- **Author's Note** in the bottom-left menu opens this extension instead of the built-in panel. Turn that off in the extension settings if you want the original back. The panel also has a **Built-in note** button that opens the original.
- Wand menu → **Better Author's Note**, or type `/ban`
- Extensions panel → **Better Author's Note** for the on/off switches, export and import

### Slash commands

| Command | What it does |
| --- | --- |
| `/ban [view=active\|global\|card\|chat\|library]` | Opens the panel |
| `/ban-add scope=chat limit=3 title="Rain" It starts raining.` | Adds a note and returns its id. Optional: `interval`, `position=before\|after\|chat`, `depth`, `role=system\|user\|assistant` |
| `/ban-toggle state=on\|off\|toggle Rain` | Turns a note that applies here on or off, by title or id |

## Notes

- Card notes only work in one-on-one chats. In group chats, use chat or global notes.
- The interval works like the built-in Author's Note: it counts user messages in the chat.
- The built-in Author's Note keeps working. If you import it, clear the original so the text isn't sent twice.

Tested on SillyTavern 1.19.1.
