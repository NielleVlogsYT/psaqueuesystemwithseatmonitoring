# Seat Monitoring and Online Ticket Status: Design

Date: 2026-12-29
Status: approved 2026-12-29. Nothing is built.

Items marked **(proposed)** were filled in by Claude and approved with the design. They are starting values and can be adjusted after testing.

## Why

When the waiting area is full, customers should be able to wait anywhere and still follow their number. They need to know three things: whether there is a free seat, how close their turn is, and when to come back.

## What the team decided

- The camera is an ESP32-S3 WROOM with a wide OV2640.
- Free-seat information appears on the kiosk before and after a ticket is issued, and on a web page opened from a printed QR code.
- Customers may wait anywhere, so the page must work on mobile data.
- The page is a small online status page that receives updates from the Pi (option A).
- Chairs get moved, and the total number of chairs changes.

## Goals

1. Show how many free seats the camera can see.
2. Let a customer follow their own ticket from any phone with internet.
3. Keep issuing and calling tickets when the camera or the internet is down.

## Not included

- A map of which seats are free. Chairs move, so marked positions would go wrong.
- Estimated waiting time. A wrong estimate could make someone miss their turn.
- Text messages and phone notifications. These are possible later improvements.
- Login protection for the existing admin actions. This was added separately and is in the working copy as of 2026-12-29.

## What must not happen

- An old seat count shown as if it were current.
- A customer staying outside because the room is full when their turn is near.
- Customer photos stored or sent outside the office.
- Customers needing access to the office network or the Pi.

## Approaches considered

### Reaching customers who are away

| Option | Trade-off | Result |
|---|---|---|
| A. Online status page fed by the Pi | Needs office internet; customers must check the page | **Chosen by the team** |
| B. Text messages | Cost per text; collects phone numbers | Future improvement |
| C. Office Wi-Fi only | Works only near the office | Rejected: customers can wait anywhere |

### Counting free seats

| Option | Trade-off | Result |
|---|---|---|
| Count empty chairs directly | Misses hidden chairs | **(proposed)**, to be confirmed by the photo test |
| Staff-set total minus people | Wrong if staff forget to update the total | Fallback if the photo test fails |
| Camera counts all chairs minus people | Seated people hide chairs, so it is worst when busy | Rejected |
| Mark a box around each seat | Breaks when chairs move | Rejected |

## How it fits together

```
ESP32 camera --photo--> Pi: detector --free seats--> Pi: queue server --> kiosk screen and printed QR
                                                            |
                                                            | sends out only: ticket numbers,
                                                            | windows, free seats, time
                                                            v
                                                    online status page <-- customer's phone
```

### 1. Camera (ESP32)

- Sends one photo to the Pi every 5 to 10 seconds, with a secret key so other devices cannot send fake photos. **(proposed)**
- Does no detection itself. **(proposed)**

### 2. Detector (on the Pi)

- Uses a small ready-made model that recognizes people and chairs.
- Looks only inside one outline drawn around the waiting area, so staff and service windows are ignored.
- Counts chairs with nobody on them.
- Uses the middle value of the last 5 photos, so someone walking past does not change the number. **(proposed)**
- Deletes each photo right after processing.

### 3. Seat status

The queue server keeps one current status:

| Status | When | What people see |
|---|---|---|
| Available | 1 or more empty chairs seen | "At least 5 free seats" |
| Full | No empty chairs seen | "No free seats right now. You may wait outside." |
| Unavailable | No good result for 60 seconds **(proposed)** | "Seat information unavailable" |

"At least" is used because some empty chairs may be hidden from the camera.

### 4. Kiosk

- The home screen shows the seat status.
- The ticket result shows the number, the estimated people ahead and the seat status.
- The kiosk prints a ticket with the number, a QR code and return instructions. No printing exists today, so this is new work.
- Tickets are still issued when the room is full. **(proposed)**
- If printing fails, the ticket stays valid and the QR code is shown on screen. The screen currently closes after 5 seconds, so it must stay longer in this case.

### 5. Online status page

Each ticket gets a random code used in its link. Ticket numbers restart every day, so a link using only the number could show someone else's ticket tomorrow.

The page checks for changes every 10 seconds **(proposed)** and shows the first line that applies:

| Situation | Main message |
|---|---|
| Pi has not sent an update for 2 minutes **(proposed)** | "Not updating. Please check with the office." with the last update time |
| Ticket is being served | "Go to Window 2" |
| Ticket was missed and requeued | "You missed your call. Return before 10:42." |
| About 3 or fewer people ahead **(proposed)** | "Please come back now", even if there are no free seats |
| Free seats seen | "About 8 people ahead. At least 5 free seats, you can wait inside." |
| Full | "About 8 people ahead. No free seats right now, you can wait outside." |
| Seats unavailable | "About 8 people ahead. Seat information unavailable." |
| Ticket finished, cancelled or from another day | "This ticket is not active." If it was just issued, the page asks the customer to wait a few seconds, because the first update may still be on its way. |

The Pi sends an update when something changes, at most once every 5 seconds, and at least every 30 seconds so the page can tell it is still running. **(proposed)** Updates use a secret key. If sending fails, the Pi tries again with the newest information and the queue carries on as normal.

## Queue behavior that affects this design

- **"People ahead" is an estimate.** Staff can pick any waiting ticket, not only the next one. The page counts earlier tickets in the same department and the same list (regular or priority) and always says "about".
- **A missed call is risky for people far away.** A ticket can be requeued only once and is removed 10 minutes later. The return time must be clear on the page. The printed ticket should also warn about it.

## Privacy

- Only ticket numbers, random codes, windows, seat counts and times leave the office. No names or photos.
- PSA must approve the camera and a notice should be posted in the waiting area.

## Build order

Each part can be demonstrated on its own.

1. **Ticket status:** seat status with a fake number, kiosk display, online page, QR code.
2. **Printing:** once the printer is known.
3. **Detection test:** a throwaway script run on stand-in photos, then on real office photos.
4. **Camera and detector:** built only after the test shows the counting method works.

## How we know it works

- Automatic tests cover each row of the two message tables, the people-ahead count, old seat data, and a lost internet connection.
- The existing offline test must still pass. Online sending stays off unless it is set up.
- For detection, compare the count with a manual count for each photo and report the average error. The accuracy target is still open.
- Measure detection time on the Pi 4 while the server, database and kiosk screen are all running.

## Left to the builder

- The hosting provider, detection model and QR library.

## Still needed from the team

| Needed | Affects |
|---|---|
| PSA permission for the camera and photos | Detection test, camera |
| PSA permission for the Pi to use office internet | Online status page |
| Printer model and connection | Printing |
| Room size, ceiling height, usual and maximum chairs | Camera position, number of cameras |
| One shared waiting area or two | Number of cameras and seat counts |
| Accuracy target and defense date | Test pass mark, schedule |
