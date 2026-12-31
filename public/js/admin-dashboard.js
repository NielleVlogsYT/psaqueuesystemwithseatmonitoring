const appConfig = await fetch('/api/config').then(res => res.json()).catch(() => ({ localMode: true }));

const getLocalSession = () => {
    try {
        return JSON.parse(localStorage.getItem('psa_local_session') || 'null');
    } catch (err) {
        return null;
    }
};

document.title = `${appConfig.systemName || 'PSA Queuing'} - Admin Dashboard`;
const auth = { get currentUser() { return getLocalSession(); } };
const signOut = async () => {
    try {
        await fetch('/api/local-logout', { method: 'POST' });
    } finally {
        localStorage.removeItem('psa_local_session');
    }
};
const socket = io();
socket.on('login_required', () => { window.location.href = '/login.html'; });

const toast = document.getElementById('toast');
let toastTimer;
function showToast(message, isError = false) {
    toast.textContent = message;
    toast.classList.toggle('error', isError);
    toast.classList.add('active');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove('active'), 5000);
}

const user = auth.currentUser;
let isSuperAdmin = false;
if (!user) {
    window.location.href = "login.html";
} else {
    document.getElementById('adminEmailDisplay').innerText = `Admin: ${user.email}`;
    socket.emit('register_active_user', { email: user.email, location: 'Admin Dashboard - Home' });

    const response = await fetch('/api/get-role', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: user.email })
    });
    const data = await response.json();
    if (!['admin', 'superadmin'].includes(data.role)) {
        alert("Unauthorized.");
        await signOut();
        window.location.href = "login.html";
    }
    localStorage.setItem('psa_role', data.role);
    isSuperAdmin = data.role === 'superadmin';
    if (isSuperAdmin) {
        document.getElementById('adminEmailDisplay').innerText = `Super Admin: ${user.email}`;
        document.querySelectorAll('[data-super-admin]').forEach(el => { el.hidden = false; });
        // Loaded here, not in the HTML: this page sends anyone but a super admin back to login.
        document.getElementById('createAccountFrame').src = 'createusers.html';
    }
}

socket.on('force_logout_signal', async (kickedEmail) => {
    const currentUser = auth.currentUser;
    if (currentUser && currentUser.email === kickedEmail) {
        alert("Session Terminated: You logged in from another device.");
        await signOut();
        localStorage.clear();
        sessionStorage.clear();
        window.location.href = "login.html";
    }
});

socket.on('active_users_list', (users) => {
    const container = document.getElementById('activeUsersContainer');
    if (users.length === 0) return container.innerHTML = '<li class="list-empty">No users online.</li>';
    
    container.innerHTML = users.map(user => `
        <li>
            <div class="user-header">
                <div class="online-dot"></div>
                <span>${escapeHtml(user.email)}</span>
            </div>
            <div class="user-location">
                <i class="fas fa-desktop" aria-hidden="true"></i>
                ${escapeHtml(user.location)}
            </div>
        </li>
    `).join('');
});

// --- NOW SERVING BOARD ---
let onlineUsers = null; // null until the server sends the list
let queueState = null;

function renderBoard() {
    document.querySelectorAll('.board-lane').forEach(lane => {
        const { queue, name: department } = lane.dataset;
        lane.querySelector('.board-waiting strong').textContent = queueState?.waitingQueue?.[queue]?.length ?? '-';
        lane.querySelectorAll('.board-window').forEach(tile => {
            // Same location match as queue-control.html and queue_Status.html
            const staff = onlineUsers?.find(({ location }) => {
                const place = (location || '').toLowerCase();
                return place.includes(department.toLowerCase()) && place.includes(tile.dataset.name.toLowerCase());
            });
            const ticket = queueState?.currentServing?.[queue]?.[tile.dataset.window]?.label;
            const ticketText = queueState ? ticket || 'No ticket' : '-';
            const ticketEl = tile.querySelector('strong');
            if (ticketEl.textContent !== ticketText) {
                ticketEl.textContent = ticketText;
                ticketEl.animate({ opacity: [0, 1] }, 400);
            }
            tile.classList.toggle('is-staffed', Boolean(staff));
            tile.classList.toggle('is-serving', Boolean(ticket));
            tile.title = staff?.email || '';
            tile.querySelector('.board-staff').textContent = !onlineUsers ? 'Connecting...' : staff ? staff.email.split('@')[0] : 'No staff';
        });
    });
}

socket.on('active_users_list', (users) => { onlineUsers = users || []; renderBoard(); });
socket.on('queue_update', (state) => { queueState = state; renderBoard(); });
socket.on('connect', () => socket.emit('request_queue_update'));
socket.on('disconnect', () => { onlineUsers = queueState = null; renderBoard(); });
socket.emit('request_queue_update');

document.getElementById('btnKick').addEventListener('click', () => {
    const input = document.getElementById('kickEmail');
    const status = document.getElementById('kickStatus');
    const email = input.value.trim();
    const show = (text, good) => {
        status.className = good ? 'status-msg text-success' : 'status-msg text-error';
        status.innerText = text;
        setTimeout(() => { status.innerText = ''; }, 4000);
    };
    if (!email) return show('Please enter an email.', false);
    showConfirmModal('kickUser', () => {
        socket.emit('kick_user', email, (found) => show(found ? `${email} was signed out.` : 'No account has this email.', found));
        input.value = '';
    }, email);
});

const handleAccessChange = async (endpoint, successMsg, role) => {
    const email = document.getElementById('accessEmail').value;
    const status = document.getElementById('accessStatus');
    status.className = "status-msg text-error";
    if (!email) return status.innerText = "Please enter an email.";

    try {
        const bodyData = role ? { email, role } : { email };
        const response = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(bodyData) });
        const data = await response.json();
        
        if (data.success) {
            status.className = "status-msg text-success";
            status.innerText = successMsg;
            document.getElementById('accessEmail').value = '';
            loadCreatedAccounts(); 
        } else {
            status.innerText = data.error || "The account could not be updated.";
        }
    } catch (err) { status.innerText = "Error updating database."; }
    setTimeout(() => status.innerText = '', 4000);
};

const confirmAccessChange = (type, onConfirm) => {
    const input = document.getElementById('accessEmail');
    if (input.value) return showConfirmModal(type, onConfirm, input.value);
    const status = document.getElementById('accessStatus');
    status.className = 'status-msg text-error';
    status.innerText = 'Please enter an email.';
    input.focus();
};

document.getElementById('btnBan').addEventListener('click', () => {
    confirmAccessChange('banUser', () => {
        handleAccessChange('/api/ban-user', "User banned and kicked.");
    });
});
document.getElementById('btnMakeStaff').addEventListener('click', () => {
    confirmAccessChange('makeStaff', () => {
        handleAccessChange('/api/set-role', "User role changed to Staff.", 'controller');
    });
});
document.getElementById('btnMakeAdmin').addEventListener('click', () => {
    confirmAccessChange('makeAdmin', () => {
        handleAccessChange('/api/set-role', "User role changed to Admin.", 'admin');
    });
});
document.getElementById('btnMakeSuperAdmin').addEventListener('click', () => {
    confirmAccessChange('makeSuperAdmin', () => {
        handleAccessChange('/api/set-role', "User role changed to Super Admin.", 'superadmin');
    });
});
document.getElementById('btnResetQueues').addEventListener('click', () => {
    showConfirmModal('resetQueues', () => {
        const btn = document.getElementById('btnResetQueues');
        if (btn) { btn.disabled = true; btn.textContent = 'Resetting...'; }
        socket.emit('reset_queues');
    });
});
document.getElementById('btnDailyResetQueues').addEventListener('click', () => {
    showConfirmModal('resetDailyQueues', () => {
        const btn = document.getElementById('btnDailyResetQueues');
        if (btn) { btn.disabled = true; btn.textContent = 'Resetting...'; }
        socket.emit('reset_Dailyqueues');
    });
});

document.getElementById('btnLogout').addEventListener('click', (e) => {
    e.preventDefault();
    showConfirmModal('exit', async () => {
        const user = auth.currentUser;
        try {
            if (user) {
                await fetch('/api/log-user-logout', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        email: user.email,
                        userId: user.email,
                        action: 'LOGOUT'
                    })
                });
            }
        } catch (logErr) {
            console.error('Error logging logout:', logErr);
        }
        signOut().then(() => {
            localStorage.removeItem('psa_admin_token');
            localStorage.removeItem('psa_role');
            localStorage.clear();
            sessionStorage.clear();
            window.location.href = "/login.html";
        }).catch(err => {
            console.error('Error during logout:', err);
            window.location.href = "/login.html";
        });
    });
});

// subject replaces "this user" or "this range" in the question
function showConfirmModal(type, onConfirm, subject) {
    let overlay = document.getElementById('custom-modal');
    if (!overlay) {
        overlay = document.createElement('div');
        overlay.id = 'custom-modal';
        overlay.className = 'modal-overlay';
        overlay.setAttribute('role', 'dialog');
        overlay.setAttribute('aria-modal', 'true');
        overlay.setAttribute('aria-labelledby', 'modal-title');
        overlay.innerHTML = `
            <div class="modal-box">
                <button class="modal-close-btn" id="btn-modal-close" aria-label="Close">&times;</button>
                <div id="modal-icon" class="modal-icon"></div>
                <h2 id="modal-title" class="modal-title">Confirm</h2>
                <p id="modal-text" class="modal-text">Are you sure?</p>
                <div class="modal-actions">
                    <button class="modal-btn btn-cancel" id="btn-modal-cancel">Cancel</button>
                    <button id="modal-confirm-btn" class="modal-btn">Confirm</button>
                </div>
            </div>`;
        document.body.appendChild(overlay);
        watchModal(overlay);
        document.getElementById('btn-modal-cancel').addEventListener('click', closeConfirmModal);
        document.getElementById('btn-modal-close').addEventListener('click', closeConfirmModal);
    }

    const titleObj = document.getElementById('modal-title');
    const textObj = document.getElementById('modal-text');
    const iconObj = document.getElementById('modal-icon');
    const confirmBtn = document.getElementById('modal-confirm-btn');

    const configs = {
        exit: { title: 'Sign Out', text: 'Are you sure you want to sign out?', icon: 'fas fa-sign-out-alt', action: 'Sign Out' },
        resetQueues: { title: 'Resetting All Queues to 0', text: 'Are you sure you want to reset all queues to 0? Every waiting ticket is cleared and the logs move to Master History.', icon: 'fas fa-sync-alt', danger: true, action: 'Reset All' },
        resetDailyQueues: { title: 'Resetting Today\'s Queues to 0', text: 'Are you sure you want to reset today\'s queues to 0? Today\'s ticket logs are permanently deleted.', icon: 'fas fa-calendar-day', danger: true, action: 'Reset Today' },
        banUser: { title: 'Banning a User', text: 'Are you sure you want to ban this user?', icon: 'fas fa-user-slash', danger: true, action: 'Ban User' },
        kickUser: { title: 'Signing Out a User', text: 'Are you sure you want to sign out this user on every device?', icon: 'fas fa-sign-out-alt', danger: true, action: 'Kick User' },
        makeStaff: { title: 'Changing User Role to Staff', text: 'Are you sure you want to make this user queue staff? They lose admin access, and a ban is lifted.', icon: 'fas fa-user', action: 'Make Staff' },
        makeAdmin: { title: 'Changing User Role to Admin', text: 'Are you sure you want to make this user an admin?', icon: 'fas fa-user-shield', action: 'Make Admin' },
        makeSuperAdmin: { title: 'Changing User Role to Super Admin', text: 'Are you sure you want to make this user a super admin? They will be able to manage accounts and sign staff out.', icon: 'fas fa-user-shield', action: 'Make Super Admin' },
        deleteUser: { title: 'Delete User', text: 'Are you sure you want to delete this user?', icon: 'fas fa-user-times', danger: true, action: 'Delete User' },
        removeAnnouncement: { title: 'Remove Announcement', text: 'Remove this line from the list? The TV changes when you press Save to TV.', icon: 'fas fa-trash', danger: true, action: 'Remove' },
        deleteLog: { title: 'Delete Log Entry', text: 'Are you sure you want to delete this log entry? This cannot be undone.', icon: 'fas fa-trash', danger: true, action: 'Delete' },
        deleteRange: { title: 'Delete Logs by Range', text: 'Permanently delete all logs from this range? If that includes today, the live queue is cleared too. This cannot be undone.', icon: 'fas fa-trash', danger: true, action: 'Delete Range' },
        removeMedia: { title: 'Remove Kiosk Media', text: 'Remove this item from the kiosk idle display?', icon: 'fas fa-trash', danger: true, action: 'Remove' }
    };

    const cfg = configs[type] || configs.exit;
    titleObj.innerText = cfg.title;
    textObj.innerText = subject ? cfg.text.replace(/this (user|range)/, () => subject) : cfg.text;
    iconObj.innerHTML = `<i class="${cfg.icon}"></i>`;
    iconObj.classList.toggle('danger', Boolean(cfg.danger));
    confirmBtn.textContent = cfg.action;
    confirmBtn.classList.toggle('danger', Boolean(cfg.danger));

    confirmBtn.onclick = () => {
        closeConfirmModal();
        onConfirm();
    };
    overlay.classList.add('active');
    document.getElementById('btn-modal-cancel').focus();
}

function closeConfirmModal() {
    const overlay = document.getElementById('custom-modal');
    if (overlay) overlay.classList.remove('active');
}

const sidebarIcons = document.querySelectorAll('.sidebar-icon');
const sections = document.querySelectorAll('.section');

const sectionLocations = {
    home: 'Admin Dashboard - Home',
    controls: 'Admin Dashboard - Session Control',
    usermanagement: 'Admin Dashboard - User Management',
    logs: 'Admin Dashboard - Queue Logs',
    settings: 'Admin Dashboard - Settings',
    about: 'Admin Dashboard - About'
};

const updateAdminLocation = (sectionName) => {
    const location = sectionLocations[sectionName];
    if (location) socket.emit('update_user_location', location);
};

const switchSection = (sectionName) => {
    sidebarIcons.forEach(i => {
        i.classList.remove('active');
        i.removeAttribute('aria-current');
        if (i.dataset.section === sectionName) {
            i.classList.add('active');
            i.setAttribute('aria-current', 'page');
        }
    });
    sections.forEach(s => s.classList.remove('active'));
    const target = document.getElementById(`${sectionName}Section`);
    if (target) target.classList.add('active');
    moveSidebarMarker();
    window.scrollTo(0, 0);
    if (window.innerWidth < 1024) setSidebar(false);
    updateAdminLocation(sectionName);
};

sidebarIcons.forEach(icon => {
    icon.addEventListener('click', () => {
        const section = icon.dataset.section;
        if (section === 'dashboard') return;
        if (section !== currentSection()) history.pushState(null, '', `#${section}`);
        switchSection(section);
    });
});

const psaLogo = document.getElementById('psaLogo');
if (psaLogo) {
    psaLogo.addEventListener('click', () => {
        history.replaceState(null, '', '#home');
        window.location.reload();
    });
}

const sidebar = document.getElementById('sidebar');
const toggleBtn = document.getElementById('toggleBtn');
const sidebarMarker = document.querySelector('.sidebar-marker');

function setSidebar(expanded) {
    sidebar.classList.toggle('expanded', expanded);
    toggleBtn.setAttribute('aria-expanded', String(expanded));
}

function moveSidebarMarker() {
    sidebarMarker.style.transform = `translateY(${document.querySelector('.sidebar-icon.active').offsetTop}px)`;
}

// The section lives in the address, so refresh and Back keep the admin's place.
function currentSection() {
    const name = window.location.hash.slice(1);
    const icon = [...sidebarIcons].find(i => i.dataset.section === name && !i.hidden);
    return icon && name !== 'dashboard' ? name : 'home';
}

toggleBtn.addEventListener('click', () => {
    const expanded = !sidebar.classList.contains('expanded');
    setSidebar(expanded);
    // Stay closed until the pointer leaves, or the hover preview would reopen it at once.
    sidebar.classList.toggle('no-peek', !expanded);
    if (window.innerWidth >= 1024) localStorage.setItem('psa_sidebar', expanded ? 'expanded' : 'collapsed');
});
sidebar.addEventListener('mouseleave', () => sidebar.classList.remove('no-peek'));
document.addEventListener('pointerdown', (event) => {
    if (window.innerWidth < 1024 && !sidebar.contains(event.target)) setSidebar(false);
});
window.addEventListener('popstate', () => switchSection(currentSection()));
setSidebar(sidebar.classList.contains('expanded'));
switchSection(currentSection());

// ─── UTILITY FUNCTIONS (Defined Before Usage) ───
const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[char]));

const kioskMediaFiles = document.getElementById('kioskMediaFiles');
const kioskMediaList = document.getElementById('kioskMediaList');
const kioskMediaStatus = document.getElementById('kioskMediaStatus');

async function refreshKioskMedia() {
    const response = await fetch('/api/kiosk-media', { cache: 'no-store' });
    const data = await response.json();
    if (!response.ok || !Array.isArray(data.media)) throw new Error(data.error || 'Unable to load kiosk media');
    kioskMediaList.innerHTML = data.media.length ? data.media.map((item) => `
        <article class="kiosk-media-item">
            ${item.type.startsWith('video/')
                ? `<video class="kiosk-media-preview" src="${escapeHtml(item.url)}" controls preload="metadata"></video>`
                : `<img class="kiosk-media-preview" src="${escapeHtml(item.url)}" alt="${escapeHtml(item.name)}">`}
            <p title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</p>
            <button type="button" class="kiosk-media-delete" data-media-id="${escapeHtml(item.id)}">Remove</button>
        </article>`).join('') : '<p>No kiosk media uploaded yet. Files you upload will appear here.</p>';
}

kioskMediaList.addEventListener('click', (event) => {
    const button = event.target.closest('.kiosk-media-delete');
    if (button) showConfirmModal('removeMedia', () => removeKioskMedia(button));
});

async function removeKioskMedia(button) {
    button.disabled = true;
    try {
        const response = await fetch(`/api/kiosk-media/${encodeURIComponent(button.dataset.mediaId)}`, { method: 'DELETE' });
        const data = await response.json();
        if (!response.ok || !data.success) throw new Error(data.error || 'Unable to remove kiosk media');
        kioskMediaStatus.textContent = 'Kiosk media removed.';
        await refreshKioskMedia();
    } catch (error) {
        button.disabled = false;
        kioskMediaStatus.textContent = error.message;
        console.error('Failed to remove kiosk media:', error);
    }
}

document.getElementById('uploadKioskMedia').addEventListener('click', async () => {
    const files = Array.from(kioskMediaFiles.files || []);
    if (!files.length) {
        kioskMediaStatus.textContent = 'Choose one or more picture or video files first.';
        return;
    }

    const button = document.getElementById('uploadKioskMedia');
    button.disabled = true;
    let uploaded = 0;
    try {
        for (const file of files) {
            if (file.size > 100 * 1024 * 1024) throw new Error(`${file.name} exceeds the 100 MB file limit`);
            const response = await fetch('/api/kiosk-media', {
                method: 'POST',
                headers: {
                    'Content-Type': file.type,
                    'X-Original-Name': encodeURIComponent(file.name)
                },
                body: file
            });
            const data = await response.json();
            if (!response.ok || !data.success) throw new Error(data.error || `Unable to upload ${file.name}`);
            uploaded++;
        }
        kioskMediaStatus.textContent = `Uploaded ${uploaded} file${uploaded === 1 ? '' : 's'} to the kiosk.`;
    } catch (error) {
        kioskMediaStatus.textContent = `Upload stopped after ${uploaded} file${uploaded === 1 ? '' : 's'}: ${error.message}`;
        console.error('Failed to upload kiosk media:', error);
    } finally {
        button.disabled = false;
        kioskMediaFiles.value = '';
        try {
            await refreshKioskMedia();
        } catch (error) {
            kioskMediaStatus.textContent = error.message;
            console.error('Failed to refresh kiosk media list:', error);
        }
    }
});

refreshKioskMedia().catch((error) => {
    kioskMediaStatus.textContent = error.message;
    console.error('Failed to load kiosk media list:', error);
});

const announcementList = document.getElementById('announcementList');
const announcementStatus = document.getElementById('announcementStatus');
const addAnnouncement = document.getElementById('addAnnouncement');
const saveAnnouncements = document.getElementById('saveAnnouncements');

const getAnnouncementLines = () => Array.from(announcementList.querySelectorAll('input'), (input) => input.value);

function renderAnnouncements(lines) {
    announcementList.innerHTML = lines.map((line, index) => `
        <li>
            <input type="text" maxlength="200" value="${escapeHtml(line)}" aria-label="Announcement ${index + 1}">
            <button type="button" class="announcement-move" data-move="-1" aria-label="Move announcement ${index + 1} up" ${index === 0 ? 'disabled' : ''}>&uarr;</button>
            <button type="button" class="announcement-move" data-move="1" aria-label="Move announcement ${index + 1} down" ${index === lines.length - 1 ? 'disabled' : ''}>&darr;</button>
            <button type="button" class="announcement-remove" aria-label="Remove announcement ${index + 1}">Remove</button>
        </li>`).join('');
    addAnnouncement.disabled = lines.length >= 20;
    saveAnnouncements.disabled = false;
}

function changeAnnouncements(lines, focusIndex) {
    renderAnnouncements(lines);
    announcementStatus.textContent = 'Not on the TV yet. Press Save to TV.';
    (announcementList.querySelectorAll('input')[focusIndex] || addAnnouncement).focus();
}

announcementList.addEventListener('input', () => {
    announcementStatus.textContent = 'Not on the TV yet. Press Save to TV.';
});

announcementList.addEventListener('click', (event) => {
    const button = event.target.closest('button');
    if (!button) return;
    const lines = getAnnouncementLines();
    const index = Array.from(announcementList.children).indexOf(button.closest('li'));
    if (button.dataset.move) {
        const target = index + Number(button.dataset.move);
        [lines[index], lines[target]] = [lines[target], lines[index]];
        changeAnnouncements(lines, target);
        return;
    }
    showConfirmModal('removeAnnouncement', () => {
        lines.splice(index, 1);
        changeAnnouncements(lines, Math.min(index, lines.length - 1));
    });
});

addAnnouncement.addEventListener('click', () => {
    const lines = getAnnouncementLines();
    changeAnnouncements([...lines, ''], lines.length);
});

saveAnnouncements.addEventListener('click', async () => {
    saveAnnouncements.disabled = true;
    try {
        const response = await fetch('/api/announcements', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ lines: getAnnouncementLines() })
        });
        const data = await response.json();
        if (!response.ok || !data.success) throw new Error(data.error || 'Unable to save announcements');
        renderAnnouncements(data.lines);
        announcementStatus.textContent = 'Saved. Open TV displays update right away.';
    } catch (error) {
        announcementStatus.textContent = `Not saved: ${error.message}`;
        console.error('Failed to save announcements:', error);
    } finally {
        saveAnnouncements.disabled = false;
    }
});

// Add and Save stay disabled until the list loads, so a failed load cannot overwrite the saved lines.
fetch('/api/announcements', { cache: 'no-store' }).then(async (response) => {
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Unable to load announcements');
    renderAnnouncements(data.lines);
}).catch((error) => {
    announcementStatus.textContent = error.message;
    console.error('Failed to load announcements:', error);
});

const getRoleBadge = (role) => {
    const roleMap = {
        admin:      { tone: 'badge-blue', label: 'Admin' },
        staff:      { tone: '', label: 'Staff' },
        controller: { tone: '', label: 'Controller' },
        superadmin: { tone: 'badge-gold', label: 'Super Admin' },
        viewer:     { tone: '', label: 'Viewer' },
        banned:     { tone: 'badge-red', label: 'Banned' },
    };
    const r = roleMap[(role || '').toLowerCase()] || { tone: '', label: escapeHtml(role || 'Unknown') };
    return `<span class="badge ${r.tone}">${r.label}</span>`;
};

const getStatusBadge = (status) => {
    const text = String(status).replace(/_/g, ' ').toLowerCase();
    const tone = /terminated/.test(text) ? 'badge-red'
        : /requeue/.test(text) ? 'badge-gold'
        : /completed/.test(text) ? 'badge-blue' : '';
    return `<span class="badge ${tone}">${escapeHtml(text)}</span>`;
};

const departmentNames = { national: 'National ID', civil: 'Civil Registration' };
const windowNames = { window1: 'Window 1', window2: 'Window 2', window3: 'Window 3', priorityWindow: 'Priority Window' };

// ─── CREATED ACCOUNTS MANAGEMENT ───
const loadCreatedAccounts = async () => {
    const tableBody = document.getElementById('accountsTableBody');
    if (!tableBody) return;
    try {
        const response = await fetch('/api/system-logs/roles');
        const data = await response.json();
        
        if (data.success && Array.isArray(data.roles)) {
            if (data.roles.length === 0) {
                tableBody.innerHTML = '<tr><td colspan="3" class="table-message">No accounts found.</td></tr>';
                return;
            }
            
            tableBody.innerHTML = data.roles.map(acc => `
                <tr>
                    <td class="cell-strong">${escapeHtml(acc.email)}</td>
                    <td>${getRoleBadge(acc.role)}</td>
                    <td>
                        <button class="btn-edit-account" data-email="${escapeHtml(acc.email)}" aria-label="Edit ${escapeHtml(acc.email)}" title="Edit email or password"><i class="fas fa-pencil-alt" aria-hidden="true"></i> Edit</button>
                        <button class="btn-delete-account" data-email="${escapeHtml(acc.email)}">Delete</button>
                    </td>
                </tr>
            `).join('');
            
            document.querySelectorAll('.btn-delete-account').forEach(btn => {
                btn.addEventListener('click', (e) => {
                    const email = e.currentTarget.getAttribute('data-email');
                    showConfirmModal('deleteUser', async () => {
                        try {
                            const res = await fetch('/api/delete-user/' + encodeURIComponent(email), { method: 'DELETE' });
                            const result = await res.json();
                            if (result.success) {
                                loadCreatedAccounts(); 
                            } else {
                                showToast(result.error || 'Failed to delete user.', true);
                            }
                        } catch (err) {
                            console.error(err);
                            showToast('Error deleting user.', true);
                        }
                    }, email);
                });
            });
            document.querySelectorAll('.btn-edit-account').forEach(btn => {
                btn.addEventListener('click', () => openEditAccountModal(btn.dataset.email));
            });
        } else {
            tableBody.innerHTML = '<tr><td colspan="3" class="table-message text-error">Error loading accounts.</td></tr>';
        }
    } catch (err) {
        tableBody.innerHTML = '<tr><td colspan="3" class="table-message text-error">Error loading accounts.</td></tr>';
    }
};

// ─── TICKET LOGS MANAGEMENT (WITH FRONTEND PAGINATION) ───
let editingAccountEmail = '';
const editAccountModal = document.getElementById('editAccountModal');
const openEditAccountModal = (email) => {
    editingAccountEmail = email;
    document.getElementById('editUserEmail').value = email;
    document.getElementById('editUserPassword').value = '';
    document.getElementById('editAccountStatus').innerText = 'Leave the new password blank to keep it unchanged.';
    editAccountModal.classList.add('active');
};
const closeEditAccountModal = () => editAccountModal.classList.remove('active');
document.getElementById('btnCloseEditAccount').addEventListener('click', closeEditAccountModal);
document.getElementById('btnCancelEditAccount').addEventListener('click', closeEditAccountModal);
document.getElementById('btnSaveEditAccount').addEventListener('click', async () => {
    const emailInput = document.getElementById('editUserEmail');
    const passwordInput = document.getElementById('editUserPassword');
    const status = document.getElementById('editAccountStatus');
    const saveButton = document.getElementById('btnSaveEditAccount');
    if (!emailInput.reportValidity()) return;

    saveButton.disabled = true;
    status.innerText = '';
    try {
        const response = await fetch('/api/update-user', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                oldEmail: editingAccountEmail,
                email: emailInput.value.trim(),
                password: passwordInput.value
            })
        });
        const result = await response.json();
        if (!response.ok || !result.success) throw new Error(result.error || 'Failed to update account.');
        closeEditAccountModal();
        await loadCreatedAccounts();
    } catch (err) {
        status.innerText = err.message;
    } finally {
        saveButton.disabled = false;
    }
});

let systemLogs = [];
let currentTicketLogPage = 1 ;
const rowsPerTicketPage = 10 ; 

const formatLogLine = (log) => {
    return {
        timestamp: log.timestamp_readable || (log.iso_timestamp ? new Date(log.iso_timestamp).toLocaleString() : new Date().toLocaleString()),
        customerType: Stats.getType(log),
        department: log.department || (log.dept ? log.dept.toUpperCase() : 'UNKNOWN'),
        ticketId: log.ticketId || log.label || log.id || 'un',
        windows: log.windows || log.window || '',
        staff: log.staff || '',
        status: log.status || log.action || 'Unknown'
    };
};

const getFilteredLogs = () => {
    const filterDate = document.getElementById('ticketLogDateFilter').value;
    const filterDept = document.getElementById('ticketLogDeptFilter').value;
    return systemLogs.filter(log => {
        if (filterDept && (log.department || log.dept || '').toLowerCase() !== filterDept) return false;
        if (!filterDate) return true;
        const logDateStr = log.iso_timestamp || log.timestamp;
        if (!logDateStr) return false;
        const logDate = new Date(logDateStr);
        return `${logDate.getFullYear()}-${String(logDate.getMonth() + 1).padStart(2, '0')}-${String(logDate.getDate()).padStart(2, '0')}` === filterDate;
    });
};

const renderLogs = () => {
    const tableBody = document.getElementById('logsTableBody');
    const pageInfo = document.getElementById('ticketLogsPageInfo');
    const btnPrev = document.getElementById('btnPrevTicketLogs');
    const btnNext = document.getElementById('btnNextTicketLogs');
    if (!tableBody) return;

    const filteredLogs = getFilteredLogs();
    if (filteredLogs.length === 0) {
        tableBody.innerHTML = `<tr><td colspan="8" class="table-message">${document.getElementById('ticketLogDateFilter').value || document.getElementById('ticketLogDeptFilter').value ? 'No tickets match these filters.' : 'No logs available.'}</td></tr>`;
        if (pageInfo) pageInfo.innerText = "Page 1 of 1";
        if (btnPrev) btnPrev.disabled = true;
        if (btnNext) btnNext.disabled = true;
        return;
    }

    const totalPages = Math.ceil(filteredLogs.length / rowsPerTicketPage) || 1;
    
    if (currentTicketLogPage > totalPages) currentTicketLogPage = totalPages;
    if (currentTicketLogPage < 1) currentTicketLogPage = 1;


    const startIndex = (currentTicketLogPage - 1) * rowsPerTicketPage;
    const endIndex = startIndex + rowsPerTicketPage;
    const paginatedLogs = filteredLogs.slice(startIndex, endIndex);

    tableBody.innerHTML = paginatedLogs.map(log => {
        const row = formatLogLine(log);
        return `
            <tr>
                <td>${escapeHtml(row.timestamp)}</td>
                <td>${escapeHtml(row.customerType)}</td>
                <td>${escapeHtml(departmentNames[String(row.department).toLowerCase()] || row.department)}</td>
                <td class="cell-strong">${escapeHtml(row.ticketId)}</td>
                <td>${escapeHtml(windowNames[row.windows] || row.windows || 'Unassigned')}</td>
                <td>${escapeHtml(row.staff || '-')}</td>
                <td>${getStatusBadge(row.status)}</td>
                <td><button class="delete-btn" data-id="${escapeHtml(log._id)}" data-collection="${log.archivedAt ? 'master_history' : 'ticket_logs'}" aria-label="Delete log for ${escapeHtml(row.ticketId)}">Delete</button></td>
            </tr>`;
    }).join('');

    if (pageInfo) {
        pageInfo.innerText = `Page ${currentTicketLogPage} of ${totalPages} (${filteredLogs.length} total entries)`;
    }
    
    if (btnPrev) {
        btnPrev.disabled = currentTicketLogPage === 1;
    }
    if (btnNext) {
        btnNext.disabled = currentTicketLogPage === totalPages;
    }
};

const loadSystemLogs = async () => {
    const dateInput = document.getElementById('ticketLogDateFilter');
    const deptInput = document.getElementById('ticketLogDeptFilter');
    const [date, department] = [dateInput.value, deptInput.value];
    // Without a date, only the logs since the last reset; a date also looks in the history.
    const params = new URLSearchParams(date ? { date } : { liveOnly: 'true' });
    if (department) params.append('department', department);

    let logs = [];
    try {
        const data = await fetch(`/api/system-logs/ticket_logs?${params}`).then(response => response.json());
        if (data.success && Array.isArray(data.logs)) logs = data.logs;
    } catch (err) {
        console.error('Failed to load logs:', err);
    }
    if (dateInput.value !== date || deptInput.value !== department) return; // the filters changed; a newer request is on its way
    systemLogs = logs;
    renderLogs();
};

for (const id of ['ticketLogDateFilter', 'ticketLogDeptFilter']) {
    document.getElementById(id).addEventListener('change', () => {
        currentTicketLogPage = 1;
        loadSystemLogs();
    });
}

document.getElementById('btnPrevTicketLogs').addEventListener('click', () => {
    if (currentTicketLogPage > 1) { currentTicketLogPage--; renderLogs(); }
});

document.getElementById('btnNextTicketLogs').addEventListener('click', () => {
    const totalPages = Math.ceil(getFilteredLogs().length / rowsPerTicketPage);
    if (currentTicketLogPage < totalPages) { currentTicketLogPage++; renderLogs(); }
});

const downloadLogsAsCSV = () => {
    const rowsToExport = getFilteredLogs();

    if (rowsToExport.length === 0) {
        showToast(systemLogs.length ? "No tickets match these filters." : "No logs to export.", true);
        return;
    }

    const headers = ["Timestamp", "Customer Type", "Department", "Ticket ID", "Windows", "Status", "Staff"];
    const csvLines = [
        headers.join(","),
        ...rowsToExport.map(log => {
            const row = formatLogLine(log);
            return [
                row.timestamp,
                row.customerType,
                row.department,
                row.ticketId,
                row.windows,
                row.status,
                row.staff
            ].map(value => `"${String(value ?? "").replace(/"/g, '""')}"`).join(",");
        })
    ];

    const csvContent = "\uFEFF" + csvLines.join("\n");

    const today = new Date().toISOString().slice(0, 10);
    const filename = `PSA_System_Logs_${today}_${rowsToExport.length}rows.csv`;

    const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = filename;
    link.style.display = "none";
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);

    showToast(`Export complete: ${rowsToExport.length} rows`);
};

document.getElementById('btnDownloadLogs').addEventListener('click', downloadLogsAsCSV);
socket.on('ticket_logs_updated', loadSystemLogs);

async function deleteLog(id, collection) {
    try {
        const collections = collection === 'master_history'
            ? ['master_history', 'ticket_logs']
            : ['ticket_logs', 'master_history'];
        let deleted = false;
        for (const col of collections) {
            const response = await fetch(`/api/system-logs/${col}/${id}`, { method: 'DELETE' });
            const data = await response.json();
            if (data.success) { deleted = true; break; }
        }
        if (!deleted) throw new Error('Failed to delete log from any collection.');
        showToast('Log entry deleted.');
        loadSystemLogs();
    } catch (err) {
        console.error(err);
        showToast('The log entry could not be deleted.', true);
    }
}

document.addEventListener('click', (e) => {
    if (!e.target.classList.contains('delete-btn')) return;
    const { id, collection } = e.target.dataset;
    showConfirmModal('deleteLog', () => deleteLog(id, collection));
});

// Delete range modal handlers
const btnDeleteRange = document.getElementById('btnDeleteRange');
const deleteRangeModal = document.getElementById('deleteRangeModal');
const deleteRangeClose = document.getElementById('deleteRangeClose');
const cancelDeleteRange = document.getElementById('cancelDeleteRange');
const confirmDeleteRange = document.getElementById('confirmDeleteRange');

function openDeleteRangeModal() {
    if (deleteRangeModal) deleteRangeModal.classList.add('active');
}
function closeDeleteRangeModal() {
    if (deleteRangeModal) deleteRangeModal.classList.remove('active');
}

if (btnDeleteRange) btnDeleteRange.addEventListener('click', openDeleteRangeModal);
if (deleteRangeClose) deleteRangeClose.addEventListener('click', closeDeleteRangeModal);
if (cancelDeleteRange) cancelDeleteRange.addEventListener('click', closeDeleteRangeModal);

if (confirmDeleteRange) {
    const status = document.getElementById('deleteRangeStatus');
    confirmDeleteRange.addEventListener('click', () => {
        const start = new Date(document.getElementById('deleteRangeStart').value);
        const end = new Date(document.getElementById('deleteRangeEnd').value);
        if (isNaN(start.getTime()) || isNaN(end.getTime())) { status.innerText = 'Please select both start and end date/time.'; return; }
        if (start >= end) { status.innerText = 'The end must be after the start.'; return; }
        status.innerText = '';

        showConfirmModal('deleteRange', async () => {
            confirmDeleteRange.disabled = true;
            try {
                const resp = await fetch('/api/system-logs/delete_range', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ start: start.toISOString(), end: end.toISOString(), collections: ['master_history', 'ticket_logs'] })
                });
                const result = await resp.json();
                if (!result.success) throw new Error(result.error || 'unknown error');
                const totalDeleted = Object.values(result.deleted || {}).reduce((a, b) => typeof b === 'number' ? a + b : a, 0);
                closeDeleteRangeModal();
                showToast(`${totalDeleted} record(s) deleted.`);
                loadSystemLogs();
            } catch (err) {
                console.error(err);
                status.innerText = `Deletion failed: ${err.message}`;
            } finally {
                confirmDeleteRange.disabled = false;
            }
        }, `${start.toLocaleString()} to ${end.toLocaleString()}`);
    });
}

socket.on('reset_queues_success', () => {
    const btn = document.getElementById('btnResetQueues');
    if (btn) { btn.disabled = false; btn.textContent = 'Reset All Queues to 0'; }
    loadSystemLogs();
});

socket.on('reset_Dailyqueues_success', () => {
    const btn = document.getElementById('btnDailyResetQueues');
    if (btn) { btn.disabled = false; btn.textContent = 'Reset Today Queues to 0'; }
    loadSystemLogs();
});

// --- INITIALIZERS ---
if (isSuperAdmin) loadCreatedAccounts();
loadSystemLogs();

// --- NAVIGATION ROUTING LOGIC ---
let selectedDepartmentId = '';
document.getElementById('dashboardLink').addEventListener('click', function() {
    window.location.href = 'stats_Dashboard.html';
});

document.querySelectorAll('.user-management-tab').forEach(button => {
    button.addEventListener('click', () => {
        const showAccounts = button.dataset.userTab === 'accounts';
        document.getElementById('createAccountPanel').hidden = showAccounts;
        document.getElementById('userAccountsPanel').hidden = !showAccounts;
        if (showAccounts) loadCreatedAccounts(); // includes accounts made in the create form
        document.querySelectorAll('.user-management-tab').forEach(tab => {
            tab.classList.toggle('active', tab === button);
            tab.setAttribute('aria-pressed', String(tab === button));
        });
    });
});

// --- SETTINGS MENU LOGIC ---
const darkModeToggle = document.getElementById('darkModeToggle');
function setDarkMode(enabled) {
    document.documentElement.classList.toggle('dark-theme', enabled);
    document.body.classList.toggle('dark-theme', enabled);
}
if (localStorage.getItem('psa_dark_mode') === 'enabled') {
    darkModeToggle.checked = true;
    setDarkMode(true);
}

darkModeToggle.addEventListener('change', function(e) {
    const enabled = e.target.checked;
    if (document.startViewTransition) document.startViewTransition(() => setDarkMode(enabled));
    else setDarkMode(enabled);
    localStorage.setItem('psa_dark_mode', e.target.checked ? 'enabled' : 'disabled');
});

document.getElementById('btnSwitchController').addEventListener('click', () => {
    window.location.href = 'queue-control.html';
});

// --- ACCOUNT CONTROLS MODAL LOGIC ---
const accountModal = document.getElementById('accountModal');

document.getElementById('btnManageAccount').addEventListener('click', () => {
    const user = auth.currentUser;
    if (user) {
        document.getElementById('accNewEmail').value = user.email;
        document.getElementById('accCurrentPassword').value = '';
        document.getElementById('accNewPassword').value = '';
        document.getElementById('accConfirmNewPassword').value = '';
        document.getElementById('accountUpdateStatus').innerText = '';
        accountModal.classList.add('active');
    }
});

document.getElementById('btnCancelAccountTop').addEventListener('click', () => {
    accountModal.classList.remove('active');
});

document.getElementById('btnCancelAccount').addEventListener('click', () => {
    accountModal.classList.remove('active');
});

document.getElementById('btnSaveAccount').addEventListener('click', async () => {
    const statusEl = document.getElementById('accountUpdateStatus');
    const button = document.getElementById('btnSaveAccount');
    const currentPassword = document.getElementById('accCurrentPassword').value;
    const newPassword = document.getElementById('accNewPassword').value;
    const show = (text, good) => {
        statusEl.className = good ? 'status-msg text-success' : 'status-msg text-error';
        statusEl.innerText = text;
    };
    if (!currentPassword || !newPassword) return show('Please fill in all password fields.');
    if (newPassword !== document.getElementById('accConfirmNewPassword').value) return show('The two new passwords do not match.');

    button.disabled = true;
    try {
        const response = await fetch('/api/local-change-password', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: auth.currentUser.email, currentPassword, newPassword })
        });
        const result = await response.json();
        if (!response.ok || !result.success) throw new Error(result.error || 'Could not change the password.');
        for (const id of ['accCurrentPassword', 'accNewPassword', 'accConfirmNewPassword']) document.getElementById(id).value = '';
        show('Password changed. Other devices were signed out.', true);
    } catch (error) {
        show(error.message);
    } finally {
        button.disabled = false;
    }
});

document.querySelectorAll('.toggle-password').forEach(icon => {
    icon.addEventListener('click', function() {
        const targetId = this.getAttribute('data-target');
        const input = document.getElementById(targetId);
        if (input.type === 'password') {
            input.type = 'text';
            this.classList.remove('fa-eye');
            this.classList.add('fa-eye-slash');
        } else {
            input.type = 'password';
            this.classList.remove('fa-eye-slash');
            this.classList.add('fa-eye');
        }
    });
});

const privacyModal = document.getElementById('privacyModal');

document.getElementById('btnReviewPrivacy').addEventListener('click', () => {
    privacyModal.classList.add('active');
    document.getElementById('privIpAddress').value = 'Local network';
    document.getElementById('privDeviceList').innerHTML = 'Local mode uses this browser session on your LAN.';
    document.getElementById('privacyStatus').innerText = '';
});

document.getElementById('btnCancelPrivacyTop').addEventListener('click', () => privacyModal.classList.remove('active'));

document.getElementById('btnCancelPrivacy').addEventListener('click', () => privacyModal.classList.remove('active'));

const kioskMediaModal = document.getElementById('kioskMediaModal');

document.getElementById('btnManageKioskMedia').addEventListener('click', () => kioskMediaModal.classList.add('active'));

document.getElementById('btnCloseKioskMediaTop').addEventListener('click', () => kioskMediaModal.classList.remove('active'));

document.getElementById('btnCloseKioskMedia').addEventListener('click', () => kioskMediaModal.classList.remove('active'));

// Closing keeps unsaved lines, so reopening shows them with the "Not on the TV yet" note.
// Daily backup: GET shows the last one, POST makes another.
async function updateBackupStatus(method) {
    const status = document.getElementById('backupStatus');
    const button = document.getElementById('btnBackUpNow');
    button.disabled = true;
    if (method === 'POST') status.innerText = 'Backing up...';
    try {
        const response = await fetch('/api/backup', { method, cache: 'no-store' });
        const { error, lastBackup, folder, sameComputer } = await response.json();
        if (!folder) throw new Error(error);
        const last = lastBackup
            ? `Last backup: ${new Date(lastBackup).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' })}.`
            : 'No backup yet.';
        const place = sameComputer ? 'Saved on the server computer only. Set up a USB drive to be safe if its disk fails.' : `Saved in ${folder}.`;
        status.innerText = error ? `The backup failed. ${error} ${last}` : `${last} ${place}`;
        status.classList.toggle('text-error', Boolean(error));
        if (method === 'POST') showToast(error ? 'The backup failed.' : 'Backup saved.', Boolean(error));
    } catch (err) {
        console.error('Backup status failed:', err);
        status.innerText = 'Could not check the backup.';
        status.classList.add('text-error');
    } finally {
        button.disabled = false;
    }
}
document.getElementById('btnBackUpNow').addEventListener('click', () => updateBackupStatus('POST'));
updateBackupStatus('GET');

const announcementsModal = document.getElementById('announcementsModal');

document.getElementById('btnManageAnnouncements').addEventListener('click', () => announcementsModal.classList.add('active'));

document.getElementById('btnCloseAnnouncementsTop').addEventListener('click', () => announcementsModal.classList.remove('active'));

document.getElementById('btnCloseAnnouncements').addEventListener('click', () => announcementsModal.classList.remove('active'));

document.getElementById('btnSignOut').addEventListener('click', () => {
    showConfirmModal('exit', async () => {
        try {
            const user = auth.currentUser;
            if (user) {
                await fetch('/api/log-user-logout', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ email: user.email, userId: user.uid })
                });
            }
        } catch (err) {
            console.error('Error logging logout:', err);
        }
        
        signOut().then(() => {
            localStorage.removeItem('psa_admin_token');
            localStorage.removeItem('psa_role');
            localStorage.clear();
            sessionStorage.clear();
            window.location.href = "/login.html";
        }).catch(err => {
            console.error('Error during logout:', err);
            window.location.href = "/login.html";
        });
    });
});

document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    // Top modal only: the confirm box opens over the announcements modal.
    [...document.querySelectorAll('.modal-overlay.active, .modal-blur-overlay.active')].pop()?.classList.remove('active');
});

// --- MODAL FOCUS ---
// Every modal opens by getting the "active" class, so this covers all of them, the About one too.
let lastPageFocus = null;
document.addEventListener('focusin', (event) => {
    if (!event.target.closest('.modal-overlay, .modal-blur-overlay')) lastPageFocus = event.target;
});

const modalObserver = new MutationObserver(() => {
    const top = [...document.querySelectorAll('.modal-overlay.active, .modal-blur-overlay.active')].pop();
    document.querySelectorAll('.sidebar, .navbar, .section').forEach(el => { el.inert = Boolean(top); });
    if (!top) lastPageFocus?.focus({ preventScroll: true });
    else if (!top.contains(document.activeElement)) (top.querySelector('.input-group input:not([readonly])') || top.querySelector('.btn-cancel, .modal-close-btn')).focus();
});
function watchModal(overlay) { modalObserver.observe(overlay, { attributeFilter: ['class'] }); }
document.querySelectorAll('.modal-overlay, .modal-blur-overlay').forEach(watchModal);
