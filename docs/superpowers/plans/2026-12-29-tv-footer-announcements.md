# TV Footer Announcements Implementation Plan

**Goal:** admins edit the TV footer lines from Settings.
**Spec:** `docs/superpowers/specs/2026-12-29-tv-footer-announcements-design.md`
**Tech stack:** existing Express, Socket.IO and plain JavaScript; no new packages. Built inline in one session, no commits until asked.

## Review focus
- A damaged list file: the server reports an error and the editor cannot save over it.
- Text containing HTML: shown as typed on the TV and in the editor.
- A TV that reconnects: fetches the list again, without restarting the scroll if nothing changed.
- A long list: scrolls at the same speed as a short one.

### Task 1: server (`server.js`, test in `tools/test-offline.cjs`)
- [x] Failing test: five default lines; `PUT` gives 401 without login, 403 for staff, 400 for bad input; saved lines are trimmed, broadcast and kept after restart
- [x] `GET /api/announcements` -> `{ success, lines: string[] }`
- [x] `PUT /api/announcements` with `{ lines }`, admin only; emits `announcements_updated`
- [x] File path can be set with `ANNOUNCEMENTS_FILE`, used by tests

### Task 2: TV (`public/queue_Status.html`)
- [x] `loadAnnouncements()` on `connect` and `announcements_updated`; scroll time follows the strip's width

### Task 3: editor (`public/admin_dashboard.html`, `public/js/admin-dashboard.js`, `public/css/admin_dashboard.css`)
- [x] Line inputs with up, down, Remove (existing confirm modal), Add line, Save to TV

### Task 4: check in the browser, then update `OFFLINE-SETUP.md` and the project memory
- [x] Edit, reorder, remove, save; watch an open TV page update; dark mode and phone width
