// Builds the Excel report of the statistics page. Also loaded by tests/test-stats.cjs.
(function (root) {
    const Stats = typeof module !== 'undefined' ? require('./stats-data.js') : root.Stats;
    const { DEPARTMENTS, WINDOWS, TYPES } = Stats;
    const BLUE = 'FF193B7A', BLUE_SOFT = 'FFE8EEF9', LINE = 'FFD8E0EA', GREY = 'FF526173';
    const DATE = 'mmm d, yyyy', TIME = 'h:mm AM/PM', MINUTES = '0.0', COUNT = '#,##0', PERCENT = '0.0%';
    const NOT_RECORDED = 'Not recorded';
    const border = { top: { style: 'thin', color: { argb: LINE } }, bottom: { style: 'thin', color: { argb: LINE } } };
    const fill = argb => ({ type: 'pattern', pattern: 'solid', fgColor: { argb } });
    const round = value => value === null ? null : Math.round(value * 10) / 10;
    const columnName = number => String.fromCharCode(64 + number);

    function addSheet(workbook, name, info, widths, options = {}) {
        const sheet = workbook.addWorksheet(name, {
            pageSetup: {
                paperSize: 9, orientation: options.portrait ? 'portrait' : 'landscape', horizontalCentered: true,
                // Excel ignores manual page breaks while "fit to page" is on; Summary uses breaks.
                ...(options.portrait ? {} : { fitToPage: true, fitToWidth: 1, fitToHeight: 0 }),
                margins: { left: 0.4, right: 0.4, top: 0.5, bottom: 0.6, header: 0.3, footer: 0.3 }
            },
            headerFooter: { oddFooter: `&L${name}&RPage &P of &N` }
        });
        widths.forEach((width, index) => { sheet.getColumn(index + 1).width = width; });
        sheet.getCell('A1').value = options.title || name;
        sheet.getCell('A1').font = { bold: true, size: 16, color: { argb: BLUE } };
        sheet.getRow(1).height = 24;
        sheet.getCell('A2').value = info;
        sheet.getCell('A2').font = { color: { argb: GREY } };
        return sheet;
    }

    function styleHeader(row, columns) {
        row.height = 32;
        for (let column = 1; column <= columns; column++) {
            const cell = row.getCell(column);
            cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
            cell.fill = fill(BLUE);
            cell.alignment = { vertical: 'middle', horizontal: column === 1 ? 'left' : 'center', wrapText: true };
        }
    }

    // formats: one number format per column; columns without one are text.
    function addRow(sheet, values, formats = [], total = false) {
        const row = sheet.addRow(values);
        values.forEach((value, index) => {
            const cell = row.getCell(index + 1);
            cell.border = border;
            if (formats[index]) {
                cell.numFmt = formats[index];
                cell.alignment = { horizontal: index === 0 ? 'left' : 'right' };
            }
            if (total) {
                cell.font = { bold: true };
                cell.fill = fill(BLUE_SOFT);
            }
        });
        return row;
    }

    function finishTable(sheet, headerRow, columns, { filter = true } = {}) {
        sheet.views = [{ state: 'frozen', ySplit: headerRow, showGridLines: false }];
        sheet.pageSetup.printTitlesRow = `${headerRow}:${headerRow}`;
        if (filter) sheet.autoFilter = { from: { row: headerRow, column: 1 }, to: { row: Math.max(sheet.rowCount, headerRow), column: columns } };
    }

    const sumOf = (column, first, last, result) => ({ formula: `SUM(${columnName(column)}${first}:${columnName(column)}${last})`, result });

    function addSummary(workbook, data, info) {
        const { tickets, department, images, generatedAt } = data;
        const sheet = addSheet(workbook, 'Summary', 'Queue Statistics Report', [30, 20, 20, 20], { portrait: true, title: 'Philippine Statistics Authority' });
        sheet.views = [{ showGridLines: false }];
        const generated = `Made on ${generatedAt.toLocaleString('en-US', { timeZone: 'Asia/Manila', dateStyle: 'medium', timeStyle: 'short' })}`;
        sheet.getCell('A3').value = info;
        sheet.getCell('A3').font = { bold: true };
        sheet.getCell('A4').value = generated;
        sheet.getCell('A4').font = { color: { argb: GREY } };

        const shown = Object.keys(DEPARTMENTS).filter(key => !department || key === department);
        const columns = shown.map(key => Stats.summarize(tickets.filter(ticket => ticket.department === key)));
        if (shown.length > 1) columns.push(Stats.summarize(tickets));
        const header = sheet.getRow(6);
        header.values = ['Key figures', ...shown.map(key => DEPARTMENTS[key]), ...(shown.length > 1 ? ['Total'] : [])];
        styleHeader(header, columns.length + 1);
        const measure = (label, format, pick) => addRow(sheet, [label, ...columns.map(pick)], [null, ...columns.map(() => format)]);
        measure('Tickets issued', COUNT, item => item.issued);
        measure('Completed', COUNT, item => item.completed);
        measure('Terminated by staff', COUNT, item => item.terminated);
        measure('No-show (did not return)', COUNT, item => item.noShow);
        measure('Unfinished', COUNT, item => item.unfinished);
        measure('Share completed', PERCENT, item => item.issued ? item.completed / item.issued : 0);
        measure('Typical wait (minutes)', MINUTES, item => round(item.wait) ?? NOT_RECORDED);
        measure('Typical service (minutes)', MINUTES, item => round(item.service) ?? NOT_RECORDED);
        const note = sheet.addRow(['Typical = the middle value: half were shorter, half were longer.']);
        note.getCell(1).font = { italic: true, size: 9, color: { argb: GREY } };

        const HEIGHT_ROWS = 12;
        let top = sheet.rowCount + 1;
        images.forEach((image, index) => {
            if (index === 2 || (index > 2 && (index - 2) % 4 === 0)) sheet.getRow(top).addPageBreak();
            sheet.addImage(workbook.addImage({ base64: image.dataUrl, extension: 'png' }), {
                tl: { col: 0, row: top }, ext: { width: 640, height: Math.round(640 * image.height / image.width) }
            });
            top += HEIGHT_ROWS;
        });
    }

    function addDaily(workbook, { tickets }, info) {
        const slots = [['national', 'Regular'], ['national', 'Priority'], ['national', 'Follow Up'], ['civil', 'Regular'], ['civil', 'Priority'], ['civil', 'LCRO']];
        const sheet = addSheet(workbook, 'Daily', info, [15, 8, 10, 10, 10, 10, 10, 10, 10, 12, 12, 14], { title: 'Tickets per Day' });
        sheet.getRow(4).values = ['', '', DEPARTMENTS.national, '', '', DEPARTMENTS.civil, '', '', '', 'Result', '', ''];
        sheet.getRow(5).values = ['Date', 'Day', ...slots.map(([, type]) => type), 'Total', 'Completed', 'Not completed', 'Typical wait (min)'];
        styleHeader(sheet.getRow(4), 12);
        styleHeader(sheet.getRow(5), 12);
        sheet.getRow(4).height = 20;
        ['C4:E4', 'F4:H4', 'J4:K4'].forEach(range => sheet.mergeCells(range));

        const formats = [DATE, null, ...Array(9).fill(COUNT), MINUTES];
        const days = [...new Set(tickets.map(ticket => ticket.day))].sort();
        const totals = Array(9).fill(0);
        for (const day of days) {
            const list = tickets.filter(ticket => ticket.day === day);
            const { issued, completed, wait } = Stats.summarize(list);
            const counts = [...slots.map(([department, type]) => list.filter(ticket => ticket.department === department && ticket.type === type).length), issued, completed, issued - completed];
            counts.forEach((count, index) => { totals[index] += count; });
            addRow(sheet, [Stats.dayDate(day), Stats.formatDay(day, { weekday: 'short' }), ...counts, round(wait) ?? NOT_RECORDED], formats);
        }
        if (days.length) {
            addRow(sheet, ['Total', '', ...totals.map((total, index) => sumOf(index + 3, 6, 5 + days.length, total)),
                round(Stats.summarize(tickets).wait) ?? NOT_RECORDED], [null, ...formats.slice(1)], true);
        } else addRow(sheet, ['No tickets in this period']);
        finishTable(sheet, 5, 12, { filter: false });
        sheet.pageSetup.printTitlesRow = '4:5';
    }

    function addTypesAndWindows(workbook, { tickets }, info) {
        const sheet = addSheet(workbook, 'Types and Windows', info, [22, 18, 10, 12, 12, 12, 12, 12, 14, 14], { title: 'Customer Types and Windows' });
        const formats = [null, null, COUNT, COUNT, COUNT, COUNT, COUNT, PERCENT, MINUTES, MINUTES];
        const table = (title, second, rows) => {
            sheet.addRow([]);
            const heading = sheet.addRow([title]);
            heading.font = { bold: true, size: 13, color: { argb: BLUE } };
            styleHeader(sheet.addRow(['Department', second, 'Tickets', 'Completed', 'Terminated', 'No-show', 'Unfinished', 'Share completed', 'Typical wait (min)', 'Typical service (min)']), 10);
            if (!rows.length) return addRow(sheet, ['No tickets in this period']);
            const first = sheet.rowCount + 1;
            rows.forEach(([department, name, item]) => addRow(sheet, [department, name, item.issued, item.completed, item.terminated, item.noShow, item.unfinished,
                item.completed / item.issued, round(item.wait) ?? NOT_RECORDED, round(item.service) ?? NOT_RECORDED], formats));
            const last = sheet.rowCount;
            const total = key => rows.reduce((sum, row) => sum + row[2][key], 0);
            const issued = total('issued');
            addRow(sheet, ['Total', '', ...['issued', 'completed', 'terminated', 'noShow', 'unfinished'].map((key, index) => sumOf(index + 3, first, last, total(key))),
                { formula: `D${last + 1}/C${last + 1}`, result: total('completed') / issued }, '', ''], formats, true);
        };
        table('By customer type', 'Customer type', Object.keys(DEPARTMENTS).flatMap(department => TYPES
            .map(type => [DEPARTMENTS[department], type, Stats.summarize(Stats.filterTickets(tickets, department, type))])
            .filter(row => row[2].issued)));
        table('By window (called tickets only)', 'Window', Stats.byWindow(tickets).map(item => [item.department, item.window, item]));
        sheet.views = [{ showGridLines: false }];
    }

    function addTickets(workbook, { tickets }, info) {
        const headers = ['Date', 'Ticket no.', 'Department', 'Customer type', 'Window', 'Issued', 'Called', 'Finished', 'Wait (min)', 'Service (min)', 'Requeued', 'Result'];
        const sheet = addSheet(workbook, 'Tickets', info, [15, 18, 19, 15, 16, 12, 12, 12, 11, 12, 12, 13]);
        sheet.getRow(4).values = headers;
        styleHeader(sheet.getRow(4), headers.length);
        const formats = [DATE, null, null, null, null, TIME, TIME, TIME, MINUTES, MINUTES];
        const time = value => value === null ? '' : Stats.toPh(value);
        tickets.forEach(ticket => addRow(sheet, [Stats.dayDate(ticket.day), ticket.label, DEPARTMENTS[ticket.department] || ticket.department, ticket.type,
            WINDOWS[ticket.window] || ticket.window || '', time(ticket.issuedAt), time(ticket.calledAt), time(ticket.endedAt),
            round(ticket.waitMinutes) ?? '', round(ticket.serviceMinutes) ?? '', ticket.requeued ? 'Yes' : 'No', ticket.result], formats));
        if (!tickets.length) addRow(sheet, ['No tickets in this period']);
        finishTable(sheet, 4, headers.length);
    }

    // tools/import-dashboard-xls.cjs restores data from this sheet: keep its name and columns in step.
    function addActivityLog(workbook, { tickets }, info) {
        const headers = ['Timestamp', 'Department', 'Ticket ID', 'Category', 'Status / Action', 'Window / Counter', 'Staff'];
        const sheet = addSheet(workbook, 'Activity Log', info, [26, 20, 18, 15, 34, 18, 30]);
        sheet.getRow(4).values = headers;
        styleHeader(sheet.getRow(4), headers.length);
        tickets.flatMap(ticket => ticket.events.map(event => ({ ticket, event, time: new Date(event.iso_timestamp).getTime() })))
            .sort((a, b) => a.time - b.time)
            .forEach(({ ticket, event, time }) => addRow(sheet, [Stats.toPh(time), DEPARTMENTS[ticket.department] || ticket.department, ticket.label,
                ticket.type, event.action, WINDOWS[event.window] || event.window || '', event.staff || ''], [`${DATE} h:mm:ss AM/PM`]));
        if (!tickets.length) addRow(sheet, ['No activity in this period']);
        finishTable(sheet, 4, headers.length);
    }

    function buildWorkbook(ExcelJS, data) {
        const workbook = new ExcelJS.Workbook();
        workbook.creator = 'PSA Queuing';
        workbook.created = data.generatedAt;
        const info = [Stats.formatRange(data.range), DEPARTMENTS[data.department] || 'All departments', data.type || 'All customer types'].join('  |  ');
        [addSummary, addDaily, addTypesAndWindows, addTickets, addActivityLog].forEach(add => add(workbook, data, info));
        return workbook;
    }

    if (typeof module !== 'undefined') module.exports = { buildWorkbook };
    else root.buildWorkbook = buildWorkbook;
})(globalThis);
