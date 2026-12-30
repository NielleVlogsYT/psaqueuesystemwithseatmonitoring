// The statistics page: filters, key figures, charts and downloads. The numbers come from stats-data.js.
(function () {
    const { TYPES, RESULTS, DEPARTMENTS } = Stats;
    const $ = id => document.getElementById(id);
    const REFRESH_MS = 5000;
    // Same meaning as on the public display: blue Regular, red Priority, gold Follow Up and LCRO.
    const TYPE_COLORS = { Regular: '#234b9b', Priority: '#b52e39', 'Follow Up': '#d6a51d', LCRO: '#8a6a00' };
    const RESULT_COLORS = { Completed: '#1f8a5f', Terminated: '#c2571a', 'No-show': '#7a4fb0', Unfinished: '#a9b4c2' };
    const INK = '#182230', INK_SOFT = '#526173', BLUE = '#234b9b';
    const NO_CALL_TIMES = 'No call times recorded in this period. They are saved for tickets called from December 30, 2026.';

    const whole = value => value.toLocaleString('en-US');
    const oneDecimal = value => value.toLocaleString('en-US', { maximumFractionDigits: 1 });
    const minutes = value => value === null ? 'Not recorded' : `${oneDecimal(value)} min`;
    const share = (part, total) => total ? `${oneDecimal(part / total * 100)}%` : '0%';
    const today = () => Stats.toPhDay(Date.now());

    Chart.register(ChartDataLabels);
    Object.assign(Chart.defaults, { maintainAspectRatio: false, animation: false, color: INK_SOFT, borderColor: '#e3e9f0' });
    Object.assign(Chart.defaults.font, { family: "'Inter', 'Segoe UI', sans-serif", size: 13 });
    Object.assign(Chart.defaults.plugins.legend.labels, { boxWidth: 10, boxHeight: 10 });
    Chart.defaults.plugins.datalabels.display = false;

    const bar = { maxBarThickness: 24, borderRadius: 4 };
    // The white edge leaves a small gap between touching parts of a stacked bar.
    const stackPart = { maxBarThickness: 24, borderColor: '#ffffff', borderWidth: 1, borderSkipped: false };
    const endLabel = format => ({ display: true, anchor: 'end', align: 'end', color: INK, font: { weight: '600' }, formatter: format });
    const countAxis = title => ({ beginAtZero: true, ticks: { precision: 0 }, title: { display: true, text: title } });
    const typesShown = tickets => TYPES.filter(type => tickets.some(ticket => ticket.type === type));

    function mixBlue(amount) {
        const from = [232, 238, 249], to = [25, 59, 122];
        return `rgb(${from.map((value, index) => Math.round(value + (to[index] - value) * amount)).join(',')})`;
    }

    // Each chart returns { config, table } or { empty } for the filtered tickets.
    const CHARTS = [
        {
            id: 'tickets-over-time', wide: true, title: 'How many customers came, and when',
            note: () => 'Tickets issued, split by customer type',
            build(tickets, range) {
                const { unit, groups } = Stats.groupByTime(tickets, range);
                const types = typesShown(tickets);
                const count = (group, type) => group.tickets.filter(ticket => ticket.type === type).length;
                return {
                    config: {
                        type: 'bar',
                        data: { labels: groups.map(group => group.label), datasets: types.map(type => ({ label: type, data: groups.map(group => count(group, type)), backgroundColor: TYPE_COLORS[type], ...stackPart })) },
                        options: {
                            interaction: { mode: 'index', intersect: false },
                            scales: { x: { stacked: true, grid: { display: false } }, y: { stacked: true, ...countAxis('Tickets') } },
                            plugins: { legend: { position: 'top', align: 'start' }, tooltip: { callbacks: { footer: items => `Total: ${whole(items.reduce((sum, item) => sum + item.raw, 0))}` } } }
                        }
                    },
                    table: {
                        head: [{ hour: 'Hour', day: 'Date', month: 'Month', year: 'Year' }[unit], ...types, 'Total'],
                        rows: groups.map(group => [group.label, ...types.map(type => whole(count(group, type))), whole(group.tickets.length)])
                    }
                };
            }
        },
        {
            id: 'customer-types', title: 'Who our customers are',
            note: () => 'Tickets issued by customer type',
            build(tickets) {
                const types = typesShown(tickets);
                const counts = types.map(type => tickets.filter(ticket => ticket.type === type).length);
                return {
                    config: {
                        type: 'bar',
                        data: { labels: types, datasets: [{ data: counts, backgroundColor: types.map(type => TYPE_COLORS[type]), ...bar }] },
                        options: {
                            indexAxis: 'y', layout: { padding: { right: 48 } },
                            scales: { x: countAxis('Tickets'), y: { grid: { display: false } } },
                            plugins: { legend: { display: false }, datalabels: endLabel(whole), tooltip: { callbacks: { label: item => `${whole(item.raw)} tickets (${share(item.raw, tickets.length)})` } } }
                        }
                    },
                    table: { head: ['Customer type', 'Tickets', 'Share'], rows: types.map((type, index) => [type, whole(counts[index]), share(counts[index], tickets.length)]) }
                };
            }
        },
        {
            id: 'results', title: 'What happened to their tickets',
            note: range => `Share of tickets by result. ${range.end === today() ? 'Unfinished includes customers still in the queue.' : 'Unfinished tickets were left open at the end of the day.'}`,
            build(tickets) {
                const types = typesShown(tickets);
                const lists = types.map(type => tickets.filter(ticket => ticket.type === type));
                const counts = RESULTS.map(result => lists.map(list => list.filter(ticket => ticket.result === result).length));
                return {
                    config: {
                        type: 'bar',
                        data: { labels: types, datasets: RESULTS.map((result, row) => ({ label: result, data: counts[row].map((value, index) => value / lists[index].length * 100), backgroundColor: RESULT_COLORS[result], ...stackPart })) },
                        options: {
                            indexAxis: 'y',
                            scales: { x: { stacked: true, max: 100, ticks: { callback: value => `${value}%` } }, y: { stacked: true, grid: { display: false } } },
                            plugins: { legend: { position: 'top', align: 'start' }, tooltip: { callbacks: { label: item => `${item.dataset.label}: ${whole(counts[item.datasetIndex][item.dataIndex])} of ${whole(lists[item.dataIndex].length)} (${oneDecimal(item.raw)}%)` } } }
                        }
                    },
                    table: { head: ['Customer type', ...RESULTS, 'Total'], rows: types.map((type, index) => [type, ...counts.map(row => whole(row[index])), whole(lists[index].length)]) }
                };
            }
        },
        {
            id: 'busy-hours', title: 'When we are busiest',
            note: () => 'Average tickets issued per hour on each weekday. Darker is busier.',
            build(tickets) {
                const { hours, rows } = Stats.busyHours(tickets);
                const most = Math.max(...rows.flatMap(row => row.values));
                return {
                    config: {
                        type: 'bar',
                        // Every cell is a bar of length 1; the color carries the value.
                        data: {
                            labels: rows.map(row => row.day),
                            datasets: hours.map((hour, column) => ({
                                label: Stats.formatHour(hour), data: rows.map(() => 1), counts: rows.map(row => row.values[column]),
                                backgroundColor: rows.map(row => row.values[column] ? mixBlue(row.values[column] / most) : '#f3f5f8'),
                                borderColor: '#ffffff', borderWidth: 1, borderSkipped: false, barPercentage: 1, categoryPercentage: 1
                            }))
                        },
                        options: {
                            indexAxis: 'y', layout: { padding: { right: 24 } },
                            scales: {
                                x: { stacked: true, max: hours.length, grid: { display: false }, ticks: { stepSize: 1, callback: value => Stats.formatHour((hours[0] + value) % 24) } },
                                y: { stacked: true, grid: { display: false } }
                            },
                            plugins: {
                                legend: { display: false },
                                datalabels: { display: 'auto', color: item => item.dataset.counts[item.dataIndex] / most > 0.45 ? '#ffffff' : INK, formatter: (_, item) => item.dataset.counts[item.dataIndex] ? oneDecimal(item.dataset.counts[item.dataIndex]) : '' },
                                tooltip: { callbacks: { title: items => `${items[0].label}, from ${items[0].dataset.label}`, label: item => `${oneDecimal(item.dataset.counts[item.dataIndex])} tickets on average (${rows[item.dataIndex].openDays} day${rows[item.dataIndex].openDays === 1 ? '' : 's'})` } }
                            }
                        }
                    },
                    table: { head: ['Day', ...hours.map(Stats.formatHour)], rows: rows.map(row => [row.day, ...row.values.map(oneDecimal)]) }
                };
            }
        },
        {
            id: 'waiting-time', title: 'How long customers wait',
            note: () => 'Typical minutes from getting a ticket to being called (half waited less)',
            build(tickets) {
                const items = typesShown(tickets).map(type => ({ type, ...Stats.summarize(Stats.filterTickets(tickets, '', type)) }));
                const timed = items.filter(item => item.wait !== null);
                const table = { head: ['Customer type', 'Typical wait', '9 in 10 waited at most', 'Tickets timed'], rows: items.map(item => [item.type, minutes(item.wait), minutes(item.longWait), whole(item.waitCount)]) };
                if (!timed.length) return { empty: NO_CALL_TIMES };
                return {
                    config: {
                        type: 'bar',
                        data: { labels: timed.map(item => item.type), datasets: [{ data: timed.map(item => item.wait), backgroundColor: timed.map(item => TYPE_COLORS[item.type]), ...bar }] },
                        options: {
                            indexAxis: 'y', layout: { padding: { right: 72 } },
                            scales: { x: { beginAtZero: true, title: { display: true, text: 'Minutes' } }, y: { grid: { display: false } } },
                            plugins: { legend: { display: false }, datalabels: endLabel(minutes), tooltip: { callbacks: {
                                label: item => `Typical wait: ${minutes(item.raw)}`,
                                afterLabel: item => `9 in 10 waited at most ${minutes(timed[item.dataIndex].longWait)}\n${whole(timed[item.dataIndex].waitCount)} tickets timed`
                            } } }
                        }
                    },
                    table
                };
            }
        },
        {
            id: 'windows', wide: true, title: 'How the work is shared between windows',
            note: () => 'Customers served (completed tickets) at each window',
            build(tickets) {
                const items = Stats.byWindow(tickets);
                if (!items.length) return { empty: 'No tickets were called to a window in this period.' };
                return {
                    config: {
                        type: 'bar',
                        data: { labels: items.map(item => `${item.department}, ${item.window}`), datasets: [{ data: items.map(item => item.completed), backgroundColor: BLUE, ...bar }] },
                        options: {
                            indexAxis: 'y', layout: { padding: { right: 48 } },
                            scales: { x: countAxis('Customers served'), y: { grid: { display: false } } },
                            plugins: { legend: { display: false }, datalabels: endLabel(whole), tooltip: { callbacks: { label: item => `${whole(item.raw)} served`, afterLabel: item => `Typical service time: ${minutes(items[item.dataIndex].service)}` } } }
                        }
                    },
                    table: { head: ['Window', 'Served', 'Terminated', 'No-show', 'Typical service'], rows: items.map(item => [`${item.department}, ${item.window}`, whole(item.completed), whole(item.terminated), whole(item.noShow), minutes(item.service)]) }
                };
            }
        }
    ];

    let loaded = null; // { tickets, range } for the chosen period, before the other filters
    let view = null; // what is on screen: { tickets, range, department, type }
    let requestNumber = 0;
    const drawn = new Map();
    const asTable = new Set();

    function make(tag, text, className) {
        const element = document.createElement(tag);
        if (text !== undefined) element.textContent = text;
        if (className) element.className = className;
        return element;
    }

    function makeTable({ head, rows }) {
        const scroll = make('div', undefined, 'table-scroll');
        scroll.tabIndex = 0;
        const table = make('table');
        const headRow = table.createTHead().insertRow();
        head.forEach(text => { const cell = make('th', text); cell.scope = 'col'; headRow.append(cell); });
        const body = table.createTBody();
        rows.forEach(row => { const line = body.insertRow(); row.forEach(text => { line.insertCell().textContent = text; }); });
        scroll.append(table);
        return scroll;
    }

    CHARTS.forEach(chart => {
        const card = make('section', undefined, `chart-card${chart.wide ? ' wide' : ''}`);
        card.id = chart.id;
        card.setAttribute('aria-labelledby', `${chart.id}-title`);
        const head = make('div', undefined, 'chart-head');
        const title = make('h2', chart.title);
        title.id = `${chart.id}-title`;
        const tools = make('div', undefined, 'chart-tools');
        const tableButton = make('button', 'Show table', 'show-table');
        const pictureButton = make('button', 'Save picture', 'save-picture');
        [tableButton, pictureButton].forEach(button => {
            button.type = 'button';
            button.setAttribute('aria-label', `${button.textContent}: ${chart.title}`);
        });
        tableButton.addEventListener('click', () => {
            asTable.has(chart.id) ? asTable.delete(chart.id) : asTable.add(chart.id);
            drawChart(chart);
        });
        pictureButton.addEventListener('click', () => download(chartPicture(chart).dataUrl, `${fileName(chart.id)}.png`));
        tools.append(tableButton, pictureButton);
        head.append(title, tools);
        card.append(head, make('p', '', 'chart-note'), make('p', '', 'chart-dates'), make('div', undefined, 'chart-body'));
        $('charts').append(card);
    });

    const describeFilters = () => [Stats.formatRange(view.range), DEPARTMENTS[view.department] || 'All departments', view.type || 'All customer types'].join(' · ');
    const fileName = name => `PSA_${name}_${view.range.start}_to_${view.range.end}`;
    const buildChart = chart => view.tickets.length ? chart.build(view.tickets, view.range) : { empty: 'No tickets in this period.' };

    function drawChart(chart) {
        const card = $(chart.id);
        const body = card.querySelector('.chart-body');
        const scrolled = body.firstElementChild?.scrollTop || 0;
        const { config, table, empty } = buildChart(chart);
        drawn.get(chart.id)?.destroy();
        drawn.delete(chart.id);
        card.querySelector('.chart-note').textContent = chart.note(view.range);
        card.querySelector('.chart-dates').textContent = describeFilters();
        const tableButton = card.querySelector('.show-table');
        const showTable = asTable.has(chart.id);
        tableButton.textContent = showTable ? 'Show chart' : 'Show table';
        tableButton.setAttribute('aria-label', `${tableButton.textContent}: ${chart.title}`);
        tableButton.disabled = card.querySelector('.save-picture').disabled = !!empty;
        if (empty) return body.replaceChildren(make('p', empty, 'chart-empty'));
        if (showTable) {
            body.replaceChildren(makeTable(table));
            body.firstElementChild.scrollTop = scrolled;
            return;
        }
        const canvas = make('canvas');
        canvas.setAttribute('role', 'img');
        canvas.setAttribute('aria-label', `${chart.title}. Use Show table to read the numbers.`);
        body.replaceChildren(canvas);
        drawn.set(chart.id, new Chart(canvas, config));
    }

    // A fixed-size copy with its title and dates, for the picture download and the Excel file.
    function chartPicture(chart) {
        const { config } = buildChart(chart);
        if (!config) return null;
        const size = { width: 1000, height: 360 };
        const canvas = Object.assign(make('canvas'), size);
        config.options = {
            ...config.options, responsive: false, devicePixelRatio: 2,
            plugins: {
                ...config.options.plugins,
                title: { display: true, align: 'start', text: chart.title, color: '#193b7a', font: { size: 18, weight: '700' }, padding: { bottom: 2 } },
                subtitle: { display: true, align: 'start', text: `${chart.note(view.range)}  |  ${describeFilters()}`, padding: { bottom: 10 } }
            }
        };
        config.options.layout = { padding: { top: 14, bottom: 8, left: 14, right: Math.max(24, config.options.layout?.padding.right || 0) } };
        config.plugins = [{ id: 'whitePage', beforeDraw: ({ ctx, width, height }) => { ctx.save(); ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, width, height); ctx.restore(); } }];
        const picture = new Chart(canvas, config);
        const dataUrl = canvas.toDataURL('image/png');
        picture.destroy();
        return { dataUrl, ...size };
    }

    function drawFigures() {
        const summary = Stats.summarize(view.tickets);
        const notCompleted = summary.issued - summary.completed;
        const items = [
            ['Tickets issued', whole(summary.issued), DEPARTMENTS[view.department] ? '' : Object.entries(DEPARTMENTS).map(([key, name]) => `${name}: ${whole(view.tickets.filter(ticket => ticket.department === key).length)}`).join(', ')],
            ['Completed', whole(summary.completed), `${share(summary.completed, summary.issued)} of tickets`],
            ['Not completed', whole(notCompleted), `${whole(summary.terminated)} terminated, ${whole(summary.noShow)} no-show, ${whole(summary.unfinished)} unfinished`],
            ['Typical wait', minutes(summary.wait), summary.wait === null ? 'From ticket to being called' : `9 in 10 waited at most ${minutes(summary.longWait)}`],
            ['Typical service', minutes(summary.service), 'From being called to completed']
        ];
        $('figures').replaceChildren(...items.map(([label, value, note]) => {
            const item = make('div');
            const number = make('dd', value, value === 'Not recorded' ? 'no-value' : '');
            number.append(make('p', note));
            item.append(make('dt', label), number);
            return item;
        }));
    }

    function draw() {
        if (!loaded) return;
        const department = $('filterDepartment').value;
        [...$('filterType').options].forEach(option => { option.hidden = option.disabled = !!(department && option.dataset.department && option.dataset.department !== department); });
        if ($('filterType').selectedOptions[0]?.disabled) $('filterType').value = '';
        const type = $('filterType').value;
        view = { tickets: Stats.filterTickets(loaded.tickets, department, type), range: loaded.range, department, type };
        $('rangeTitle').textContent = Stats.formatRange(view.range);
        $('rangeNote').textContent = `Philippine time. Updated ${new Date().toLocaleTimeString('en-US', { timeZone: 'Asia/Manila', hour: 'numeric', minute: '2-digit' })}.`;
        drawFigures();
        CHARTS.forEach(drawChart);
        $('btnExport').disabled = false;
    }

    function showError(text) {
        $('statsError').textContent = text;
        $('statsError').hidden = !text;
    }

    const chosenRange = () => Stats.periodRange($('filterPeriod').value, today(), { start: $('filterStart').value, end: $('filterEnd').value });

    // shortcut: reads every log entry of the period in the browser; total them on the server if "All time" gets slow.
    async function load() {
        const range = chosenRange();
        const number = ++requestNumber;
        if (!range) return showError('Choose a From date that is not after the To date.');
        try {
            const response = await fetch(`/api/system-logs/ticket_logs?${new URLSearchParams({ startDate: range.start, endDate: range.end })}`);
            if (response.status === 401 || response.status === 403) return window.location.assign('/login.html');
            const data = await response.json();
            if (!response.ok || !data.success) throw new Error(data.error || `Request failed (${response.status})`);
            if (number !== requestNumber) return; // a newer choice is already loading
            const tickets = Stats.buildTickets(data.logs);
            if ($('filterPeriod').value === 'all') range.start = tickets[0]?.day || range.end;
            loaded = { tickets, range };
            showError('');
            draw();
        } catch (error) {
            if (number !== requestNumber) return;
            console.error('Unable to load statistics:', error);
            showError(loaded ? 'Could not load new numbers. The page still shows the last ones it received.' : 'Could not load the statistics. Check that the queue server is running, then reload this page.');
            if (!loaded) $('rangeTitle').textContent = 'Statistics unavailable';
        }
    }

    function download(url, name) {
        const link = Object.assign(make('a'), { href: url, download: name });
        document.body.append(link);
        link.click();
        link.remove();
    }

    // Only needed for exporting, so the 1 MB library loads on the first click.
    function loadExcelJS() {
        if (window.ExcelJS) return Promise.resolve();
        return new Promise((resolve, reject) => {
            const script = Object.assign(make('script'), { src: '/vendor/exceljs.min.js', onload: resolve });
            script.onerror = () => { script.remove(); reject(new Error('ExcelJS did not load')); };
            document.head.append(script);
        });
    }

    $('btnExport').addEventListener('click', async () => {
        const button = $('btnExport'), label = button.querySelector('span');
        button.disabled = true;
        label.textContent = 'Preparing...';
        try {
            await loadExcelJS();
            const images = CHARTS.map(chartPicture).filter(Boolean);
            const file = await buildWorkbook(ExcelJS, { ...view, images, generatedAt: new Date() }).xlsx.writeBuffer();
            const url = URL.createObjectURL(new Blob([file], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
            download(url, `${fileName(['Queue_Report', DEPARTMENTS[view.department], view.type].filter(Boolean).join('_').replaceAll(' ', '_'))}.xlsx`);
            setTimeout(() => URL.revokeObjectURL(url), 60000);
            showError('');
        } catch (error) {
            console.error('Excel export failed:', error);
            showError('Could not make the Excel file. Please try again.');
        } finally {
            button.disabled = false;
            label.textContent = 'Export to Excel';
        }
    });

    $('filterPeriod').addEventListener('change', () => {
        const custom = $('filterPeriod').value === 'custom';
        if (custom && !$('filterStart').value && loaded) {
            $('filterStart').value = loaded.range.start;
            $('filterEnd').value = loaded.range.end;
        }
        $('filterStart').max = $('filterEnd').max = today();
        document.querySelectorAll('.custom-date').forEach(field => { field.hidden = !custom; });
        load();
    });
    ['filterStart', 'filterEnd'].forEach(id => $(id).addEventListener('change', load));
    ['filterDepartment', 'filterType'].forEach(id => $(id).addEventListener('change', draw));

    let refreshTimer = null;
    const refreshSoon = () => {
        const range = chosenRange();
        if (refreshTimer || !range || range.end < today()) return;
        refreshTimer = setTimeout(() => { refreshTimer = null; load(); }, REFRESH_MS);
    };
    const socket = io();
    socket.on('ticket_logs_updated', refreshSoon);
    socket.on('master_history_updated', refreshSoon);
    socket.on('connect', load); // first load, and again after an outage
})();
