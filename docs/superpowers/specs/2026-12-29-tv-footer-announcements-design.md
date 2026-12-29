# TV footer announcements: design

Approved 2026-12-29.

**Why:** the five footer lines on the TV display (`queue_Status.html`) are typed into the page, so staff cannot change them.

**Goal:** an admin edits one list of lines in Settings: change, add, remove, reorder, then **Save to TV**. Open TVs update without a refresh.

**Rules**
- The list starts as the current five lines.
- Only admins can save. Reading needs no login, because the TV never logs in.
- Up to 20 lines of 200 characters. Spaces are collapsed, blank lines dropped, text is never treated as HTML. An empty list gives a blank footer.
- Remove asks for confirmation. Nothing reaches the TV before Save.
- The list survives restarts. If the server is unreachable, the TV keeps its last lines.
- Scroll speed stays the same however much text there is.

**Non-goals:** end dates, an "important" style, hiding lines, merging edits by two admins (the last save wins).

**Approaches**
- Picked: `data/announcements.json`, saved like the kiosk media list. Same for both launchers.
- Database: works, but adds database code for one short list.
- Browser storage: does not fit; the TV and admin PC are different computers.
