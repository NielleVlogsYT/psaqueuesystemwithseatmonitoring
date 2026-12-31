# TV display redesign: design

Approved 2026-12-31, from a picture of the finished look.

**Why:** customers across the room must spot their number and the window to go to. Lists were 17-23 px high on a 1080 px screen, and Civil Registration tickets had a different name on the TV (`CIVILREG-R-008`) than on the kiosk (`CR-R-008`).

**Goal:** the same page (`queue_Status.html`), easier to read from far away.

**Rules**
- Ticket digits are the largest thing on screen, with the ticket type above them. Names always match the kiosk.
- An open window with no ticket says "Open". A closed window is faded.
- A new call turns its card gold for 15 seconds, with a short pulse.
- The waiting list shows fewer, larger tickets and the total. Requeued tickets appear only under "Missed your call?", which is hidden when empty.
- The PSA background image and glass panels stay (owner's choice). Cards behind numbers are only slightly see-through.
- Voice calls, estimated times, announcements and PSA colors stay.

**Non-goals:** chimes, a Filipino version, new settings.

**Approaches**
- Picked: restyle the existing page with every size based on one screen unit.
- Rotating full-screen "now calling" view: larger numbers, but it hides the other windows.
- Live blur (`backdrop-filter`): slow on a Raspberry Pi 4B, so the panels use an already blurred copy of the image (`PSA-BG-blur.jpg`).
