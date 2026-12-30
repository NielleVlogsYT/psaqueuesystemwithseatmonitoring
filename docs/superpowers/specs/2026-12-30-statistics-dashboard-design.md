# Statistics dashboard and Excel export: design and build plan

Approved 2026-12-30.

**Why:** the old page had 14 repeated pies without dates, weekly and monthly results that were too low, and an unformatted export. Staff need charts they can read at a glance and a file they can use as it is.

**Goal:** one page, one filter row (period, department, customer type). Every chart states its dates. The Excel file follows the same filters.

**Rules**
- Dates and hours are Philippine time.
- A ticket starts at ISSUED. Later events belong to the latest ticket with that label, because labels restart daily and after a reset.
- Results: Completed, Terminated, No-show (10-minute requeue limit), Unfinished (still open, or left open at the end of the day).
- Typical wait: median from issued to first called. Typical service: median from last called to completed.
- Tickets called before 2026-12-30 have no real call time (the log stored the issue time). They show "not recorded", never 0.
- Grouping: one day by hour, up to 62 days by day, up to 24 months by month, longer by year.
- Colors: Regular blue, Priority red, Follow Up gold, LCRO dark gold.
- Every chart has hover details, a table view and a picture download.
- The export is for office use: no signature lines. It must work offline.

**Non-goals:** editable Excel charts, targets, comparing periods, dark mode, recovering old call times.

**Approaches**
- Picked: ExcelJS 4.4.0 stored in `public/vendor`; charts go in as pictures.
- Hand-written .xlsx: editable charts, but far more code.
- Keep the XML .xls: no library, but no charts, and Excel can warn on opening.

## Build plan

1. `server.js` `logEvent`: write the timestamps after the event data, so ASSIGNED keeps its own time. Test in `tools/test-offline.cjs`: ASSIGNED is later than ISSUED.
2. `public/js/stats-data.js` (browser and Node): `buildTickets(logs)`, `filterTickets`, `summarize`, `groupByTime`, `periodRange`. Tests in `tools/test-stats.cjs`.
3. `public/stats_Dashboard.html` and `public/js/stats-dashboard.js`: page, filters, charts, table views.
4. `public/js/stats-export.js`: `buildWorkbook(ExcelJS, data)` with sheets Summary, Daily, Types and Windows, Tickets, Activity Log. Test: read the file back.
5. `tools/import-dashboard-xls.cjs`: also read the Activity Log sheet of the new .xlsx. Old .xls files still work.
6. Check with sample data in a separate JSON database, and open the file in Excel.

**Review focus:** same label twice in one day; tickets issued around midnight; empty period; old records without call time; labels that look like Excel formulas.
