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

const user = auth.currentUser;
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
    if (data.role !== 'admin') {
        alert("Unauthorized.");
        await signOut();
        window.location.href = "login.html";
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
    if (users.length === 0) return container.innerHTML = '<li style="color: #888; font-weight: normal;">No users online.</li>';
    
    container.innerHTML = users.map(user => `
        <li>
            <div class="user-header">
                <div class="online-dot"></div>
                <span>${user.email}</span>
            </div>
            <div class="user-location">
                <i class="fas fa-desktop" style="margin-right: 5px; opacity: 0.7;"></i> 
                ${user.location}
            </div>
        </li>
    `).join('');
});

document.getElementById('btnKick').addEventListener('click', () => {
    const email = document.getElementById('kickEmail').value;
    if (!email) return;
    socket.emit('kick_user', email);
    document.getElementById('kickStatus').innerText = `Sign-out signal broadcasted.`;
    document.getElementById('kickEmail').value = ''; 
    setTimeout(() => document.getElementById('kickStatus').innerText = '', 4000);
});

const handleAccessChange = async (endpoint, successMsg) => {
    const email = document.getElementById('accessEmail').value;
    const status = document.getElementById('accessStatus');
    if (!email) return status.innerText = "Please enter an email.";

    try {
        const bodyData = endpoint === '/api/set-role' ? { email, role: 'admin' } : { email };
        const response = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(bodyData) });
        const data = await response.json();
        
        if (data.success) {
            status.className = "status-msg text-success";
            status.innerText = successMsg;
            document.getElementById('accessEmail').value = '';
            if (endpoint === '/api/ban-user') socket.emit('kick_user', email);
            loadCreatedAccounts(); 
        }
    } catch (err) { status.innerText = "Error updating database."; }
    setTimeout(() => status.innerText = '', 4000);
};

document.getElementById('btnBan').addEventListener('click', () => {
    showConfirmModal('banUser', () => {
        handleAccessChange('/api/ban-user', "User banned and kicked.");
    });
});
document.getElementById('btnMakeAdmin').addEventListener('click', () => {
    showConfirmModal('makeAdmin', () => {
        handleAccessChange('/api/set-role', "User promoted to Admin.");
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

function showConfirmModal(type, onConfirm) {
    let overlay = document.getElementById('custom-modal');
    if (!overlay) {
        overlay = document.createElement('div');
        overlay.id = 'custom-modal';
        overlay.className = 'modal-overlay active';
        overlay.innerHTML = `
            <div class="modal-box">
                <button class="modal-close-btn" id="btn-modal-close" aria-label="Close">&times;</button>
                <div id="modal-icon" class="modal-icon"></div>
                <h2 id="modal-title" class="modal-title">Confirm</h2>
                <p id="modal-text" class="modal-text">Are you sure?</p>
                <div class="modal-actions">
                    <button class="modal-btn btn-cancel" id="btn-modal-cancel">Cancel</button>
                    <button id="modal-confirm-btn" class="modal-btn btn-confirm">Confirm</button>
                </div>
            </div>`;
        document.body.appendChild(overlay);
        document.getElementById('btn-modal-cancel').addEventListener('click', closeConfirmModal);
        document.getElementById('btn-modal-close').addEventListener('click', closeConfirmModal);
    }

    const titleObj = document.getElementById('modal-title');
    const textObj = document.getElementById('modal-text');
    const iconObj = document.getElementById('modal-icon');
    const confirmBtn = document.getElementById('modal-confirm-btn');

    const configs = {
        exit: { title: 'Sign Out', text: 'Are you sure you want to sign out?', icon: 'fas fa-sign-out-alt', color: '#ef4444' },
        resetQueues: { title: 'Resetting All Queues to 0', text: 'Are you sure you want to reset all queues to 0?', icon: 'fas fa-sync-alt', color: '#ef4444' },
        resetDailyQueues: { title: 'Resetting Today\'s Queues to 0', text: 'Are you sure you want to reset today\'s queues to 0?', icon: 'fas fa-calendar-day', color: '#ef4444' },
        banUser: { title: 'Banning a User', text: 'Are you sure you want to ban this user?', icon: 'fas fa-user-slash', color: '#ef4444' },
        makeAdmin: { title: 'Changing User Role to Admin', text: 'Are you sure you want to change this user role to admin?', icon: 'fas fa-user-shield', color: '#3b82f6' },
        deleteUser: { title: 'Delete User', text: 'Are you sure you want to delete this user?', icon: 'fas fa-user-times', color: '#ef4444' }
    };

    const cfg = configs[type] || configs.exit;
    titleObj.innerText = cfg.title;
    textObj.innerText = cfg.text;
    iconObj.innerHTML = `<i class="${cfg.icon}"></i>`;
    iconObj.style.color = cfg.color;
    iconObj.style.background = cfg.color === '#ef4444' ? 'rgba(239, 68, 68, 0.15)' : 'rgba(59, 130, 246, 0.15)';
    confirmBtn.style.background = cfg.color;

    confirmBtn.onclick = () => {
        closeConfirmModal();
        onConfirm();
    };
    overlay.classList.add('active');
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
    document.body.classList.toggle('user-management-open', sectionName === 'usermanagement');
    sidebarIcons.forEach(i => {
        i.classList.remove('active');
        if (i.dataset.section === sectionName) i.classList.add('active');
    });
    sections.forEach(s => s.classList.remove('active'));
    const target = document.getElementById(`${sectionName}Section`);
    if (target) target.classList.add('active');
    updateAdminLocation(sectionName);
};

sidebarIcons.forEach(icon => {
    icon.addEventListener('click', () => {
        const section = icon.dataset.section;
        if (section === 'dashboard') return;
        switchSection(section);
    });
});

const psaLogo = document.getElementById('psaLogo');
if (psaLogo) {
    psaLogo.addEventListener('click', () => {
        switchSection('home');
        window.location.reload();
    });
}

const sidebar = document.getElementById('sidebar');
const toggleBtn = document.getElementById('toggleBtn');
toggleBtn.addEventListener('click', () => { sidebar.classList.toggle('expanded'); });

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
        </article>`).join('') : '<p>No kiosk media uploaded yet.</p>';
}

kioskMediaList.addEventListener('click', async (event) => {
    const button = event.target.closest('.kiosk-media-delete');
    if (!button || !confirm('Remove this item from the kiosk idle display?')) return;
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
});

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

const getRoleBadge = (role) => {
    const roleMap = {
        admin:      { bg: '#dbeafe', color: '#1e40af', label: 'Admin' },
        staff:      { bg: '#dcfce7', color: '#166534', label: 'Staff' },
        controller: { bg: '#e0f2fe', color: '#0369a1', label: 'Controller' },
        superadmin: { bg: '#fce7f3', color: '#9d174d', label: 'Super Admin' },
        viewer:     { bg: '#fef9c3', color: '#854d0e', label: 'Viewer' },
    };
    const r = roleMap[(role || '').toLowerCase()] || { bg: '#f1f5f9', color: '#475569', label: escapeHtml(role || 'Unknown') };
    return `<span class="role-badge" style="padding: 4px 10px; border-radius: 4px; background: ${r.bg}; color: ${r.color}; font-size: 0.75rem; font-weight: 600;">${r.label}</span>`;
};

const getStatusBadge = (status) => {
    const s = (status || '').toLowerCase();
    const colors = {
        active:   { bg: '#dcfce7', color: '#166534' },
        inactive: { bg: '#f1f5f9', color: '#475569' },
        banned:   { bg: '#fee2e2', color: '#991b1b' },
        pending:  { bg: '#fef9c3', color: '#854d0e' },
        login:    { bg: '#e0f2fe', color: '#0369a1' },
    };
    const c = colors[s] || { bg: '#f1f5f9', color: '#475569' };
    return `<span class="status-badge" style="padding: 4px 8px; border-radius: 4px; background: ${c.bg}; color: ${c.color}; font-size: 0.75rem;">${status || 'Unknown'}</span>`;
};

// ─── CREATED ACCOUNTS MANAGEMENT ───
const loadCreatedAccounts = async () => {
    const tableBody = document.getElementById('accountsTableBody');
    if (!tableBody) return;
    try {
        const response = await fetch('/api/system-logs/roles');
        const data = await response.json();
        
        if (data.success && Array.isArray(data.roles)) {
            if (data.roles.length === 0) {
                tableBody.innerHTML = '<tr><td colspan="3" style="padding: 20px; text-align: center; color: #888;">No accounts found.</td></tr>';
                return;
            }
            
            tableBody.innerHTML = data.roles.map(acc => `
                <tr style="border-bottom: 1px solid #f1f5f9;">
                    <td style="padding: 12px 15px; font-weight: 600; color: #1e293b;">${escapeHtml(acc.email)} <button class="btn-edit-account" data-email="${escapeHtml(acc.email)}" aria-label="Edit ${escapeHtml(acc.email)}" title="Edit email or password" style="margin-left: 10px; border: 0; background: transparent; color: #2563eb; cursor: pointer;"><i class="fas fa-pencil-alt" aria-hidden="true"></i></button></td>
                    <td style="padding: 12px 15px;">${getRoleBadge(acc.role)}</td>
                    <td style="padding: 12px 15px; text-align: center;">
                        <button class="btn-delete-account" data-email="${escapeHtml(acc.email)}" style="background: #e74c3c; color: white; border: none; padding: 6px 12px; border-radius: 4px; cursor: pointer; font-size: 0.85rem; transition: 0.2s;">
                            <i class="fas fa-trash-alt" style="margin-right: 5px;"></i>Delete
                        </button>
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
                                alert('Failed to delete user.');
                            }
                        } catch (err) {
                            console.error(err);
                            alert('Error deleting user.');
                        }
                    });
                });
            });
            document.querySelectorAll('.btn-edit-account').forEach(btn => {
                btn.addEventListener('click', () => openEditAccountModal(btn.dataset.email));
            });
        } else {
            tableBody.innerHTML = '<tr><td colspan="3" style="padding: 20px; text-align: center; color: #e74c3c;">Error loading accounts.</td></tr>';
        }
    } catch (err) {
        tableBody.innerHTML = '<tr><td colspan="3" style="padding: 20px; text-align: center; color: #e74c3c;">Error loading accounts.</td></tr>';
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
        customerType: log.customerType || log.category || (log.isPriority === true ? 'Priority' : log.isPriority === false ? 'Regular' : 'Priority'),
        department: log.department || (log.dept ? log.dept.toUpperCase() : 'UNKNOWN'),
        ticketId: log.ticketId || log.label || log.id || 'un',
        windows: log.windows || log.window || '',
        status: log.status || log.action || 'Unknown'
    };
};

const renderLogs = () => {
    const tableBody = document.getElementById('logsTableBody');
    const pageInfo = document.getElementById('ticketLogsPageInfo');
    const btnPrev = document.getElementById('btnPrevTicketLogs');
    const btnNext = document.getElementById('btnNextTicketLogs');
    const filterDate = document.getElementById('ticketLogDateFilter').value;
    const filterDept = document.getElementById('ticketLogDeptFilter').value;

    if (!tableBody) return;

    let filteredLogs = systemLogs;
    if (filterDate) {
        filteredLogs = filteredLogs.filter(log => {
            const logDateStr = log.iso_timestamp || log.timestamp;
            if (!logDateStr) return false;
            const logDate = new Date(logDateStr);
            const formattedLogDate = logDate.getFullYear() + "-" + String(logDate.getMonth() + 1).padStart(2, '0') + "-" + String(logDate.getDate()).padStart(2, '0');
            return formattedLogDate === filterDate;
        });
    }
    if (filterDept) {
        filteredLogs = filteredLogs.filter(log => {
            const dept = (log.department || log.dept || '').toLowerCase();
            return dept === filterDept;
        });
    }

    if (!filteredLogs || filteredLogs.length === 0) {
        tableBody.innerHTML = `<tr><td colspan="7" style="padding: 20px; text-align: center; color: #888;">No logs available.</td></tr>`;
        if (pageInfo) pageInfo.innerText = "Page 1 of 1";
        if (btnPrev) btnPrev.style.opacity = "0.4";
        if (btnNext) btnNext.style.opacity = "0.4";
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
            <tr style="border-bottom: 1px solid #f1f5f9;">
                <td style="padding: 12px 15px; color: #64748b;">${row.timestamp}</td>
                <td style="padding: 12px 15px; font-weight: 600; color: #1e293b;">${row.customerType}</td>
                <td style="padding: 12px 15px; color: #64748b;">${row.department}</td>
                <td style="padding: 12px 15px; color: #1e293b;">${row.ticketId}</td>
                <td style="padding: 12px 15px; color: #64748b;">${row.windows || 'Unassigned'}</td>
                <td style="padding: 12px 15px;"><span class="status-badge" style="padding: 4px 8px; border-radius: 4px; background: #dcfce7; color: #166534; font-size: 0.75rem;">${row.status}</span></td>
                <td style="padding: 12px 15px;"><button class="delete-btn" data-id="${log._id}" data-collection="${log.archivedAt ? 'master_history' : 'ticket_logs'}" style="background: #e74c3c; color: white; border: none; padding: 4px 8px; border-radius: 4px; cursor: pointer;">Delete</button></td>
            </tr>`;
    }).join('');

    if (pageInfo) {
        pageInfo.innerText = `Page ${currentTicketLogPage} of ${totalPages} (${filteredLogs.length} total entries)`;
    }
    
    if (btnPrev) {
        btnPrev.disabled = currentTicketLogPage === 1;
        btnPrev.style.opacity = currentTicketLogPage === 1 ? "0.4" : "1";
        btnPrev.style.cursor = currentTicketLogPage === 1 ? "not-allowed" : "pointer";
    }
    if (btnNext) {
        btnNext.disabled = currentTicketLogPage === totalPages;
        btnNext.style.opacity = currentTicketLogPage === totalPages ? "0.4" : "1";
        btnNext.style.cursor = currentTicketLogPage === totalPages ? "not-allowed" : "pointer";
    }
};

const loadSystemLogs = async () => {
    try {
        const filterDate = document.getElementById('ticketLogDateFilter').value;
        const filterDept = document.getElementById('ticketLogDeptFilter').value;
        
        let url = '/api/system-logs/ticket_logs';
        const params = new URLSearchParams();
        if (filterDate) params.append('date', filterDate);
        if (filterDept) params.append('department', filterDept);
        if (params.toString()) url += '?' + params.toString();
        
        const response = await fetch(url);
        const data = await response.json();
        if (data.success && Array.isArray(data.logs)) {
            // Ensure we display only active ticket_logs entries (exclude archived/master history records)
            systemLogs = data.logs.filter(l => !l.archivedAt);
        } else {
            systemLogs = [];
        }
    } catch (err) {
        systemLogs = [];
    }
    renderLogs();
};

document.getElementById('ticketLogDateFilter').addEventListener('change', () => {
    currentTicketLogPage = 1;
    renderLogs();
});

document.getElementById('ticketLogDeptFilter').addEventListener('change', () => {
    currentTicketLogPage = 1;
    renderLogs();
});

document.getElementById('btnPrevTicketLogs').addEventListener('click', () => {
    if (currentTicketLogPage > 1) { currentTicketLogPage--; renderLogs(); }
});

document.getElementById('btnNextTicketLogs').addEventListener('click', () => {
    const filterDate = document.getElementById('ticketLogDateFilter').value;
    const filterDept = document.getElementById('ticketLogDeptFilter').value;
    let filteredLogs = systemLogs;
    if (filterDate) {
        filteredLogs = filteredLogs.filter(log => {
            const logDateStr = log.iso_timestamp || log.timestamp;
            if (!logDateStr) return false;
            const logDate = new Date(logDateStr);
            const formattedLogDate = logDate.getFullYear() + "-" + String(logDate.getMonth() + 1).padStart(2, '0') + "-" + String(logDate.getDate()).padStart(2, '0');
            return formattedLogDate === filterDate;
        });
    }
    if (filterDept) {
        filteredLogs = filteredLogs.filter(log => {
            const dept = (log.department || log.dept || '').toLowerCase();
            return dept === filterDept;
        });
    }
    const totalPages = Math.ceil(filteredLogs.length / rowsPerTicketPage);
    if (currentTicketLogPage < totalPages) { currentTicketLogPage++; renderLogs(); }
});

const downloadLogsAsCSV = () => {
    const rowsToExport = Array.isArray(systemLogs) ? systemLogs : [];

    if (rowsToExport.length === 0) {
        alert("No logs to export.");
        return;
    }

    const headers = ["Timestamp", "Customer Type", "Department", "Ticket ID", "Windows", "Status"];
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
                row.status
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

    alert(`Export complete: ${rowsToExport.length} rows`);
};

document.getElementById('btnDownloadLogs').addEventListener('click', downloadLogsAsCSV);
socket.on('ticket_logs_updated', loadSystemLogs);

async function deleteLog(id, collection) {
    if (!confirm('Are you sure you want to delete this log entry?')) return;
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
        if (deleted) loadSystemLogs();
        else console.error('Failed to delete log from any collection.');
    } catch (err) { console.error(err); }
}

document.addEventListener('click', (e) => {
    if (e.target.classList.contains('delete-btn')) deleteLog(e.target.dataset.id, e.target.dataset.collection);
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
    confirmDeleteRange.addEventListener('click', async () => {
        const startInput = document.getElementById('deleteRangeStart').value;
        const endInput = document.getElementById('deleteRangeEnd').value;
        if (!startInput || !endInput) { alert('Please select both start and end date/time.'); return; }
        const start = new Date(startInput);
        const end = new Date(endInput);
        if (isNaN(start.getTime()) || isNaN(end.getTime()) || start >= end) { alert('Invalid date range. Ensure start < end.'); return; }

        if (!confirm(`Permanently delete logs from ${start.toISOString()} to ${end.toISOString()}? This cannot be undone.`)) return;

        try {
            const resp = await fetch('/api/system-logs/delete_range', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ start: start.toISOString(), end: end.toISOString(), collections: ['master_history', 'ticket_logs'] })
            });
            const result = await resp.json();
            if (result.success) {
                const totalDeleted = Object.values(result.deleted || {}).reduce((a, b) => typeof b === 'number' ? a + b : a, 0);
                alert(`Deletion completed. ${totalDeleted} record(s) removed. Refreshing logs.`);
                closeDeleteRangeModal();
                loadSystemLogs();
            } else {
                alert('Deletion failed: ' + (result.error || 'unknown'));
            }
        } catch (err) {
            console.error(err);
            alert('Deletion failed due to network or server error.');
        }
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
loadCreatedAccounts();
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
        document.querySelectorAll('.user-management-tab').forEach(tab => {
            tab.classList.toggle('active', tab === button);
            tab.style.background = tab === button ? '#134299' : '#64748b';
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
    setDarkMode(e.target.checked);
    localStorage.setItem('psa_dark_mode', e.target.checked ? 'enabled' : 'disabled');
});

const notificationsToggle = document.getElementById('notificationsToggle');
if (localStorage.getItem('psa_notifications') === 'disabled') {
    notificationsToggle.checked = false;
} else {
    notificationsToggle.checked = true;
}

notificationsToggle.addEventListener('change', function(e) {
    localStorage.setItem('psa_notifications', e.target.checked ? 'enabled' : 'disabled');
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

document.getElementById('btnSaveAccount').addEventListener('click', () => {
    const statusEl = document.getElementById('accountUpdateStatus');
    statusEl.style.color = '#f39c12';
    statusEl.innerText = 'Local mode account changes are managed from the user list.';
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
    document.getElementById('privDeviceList').innerHTML = '<div style="text-align: center; color: #64748b; padding: 15px;">Local mode uses this browser session on your LAN.</div>';
    document.getElementById('privacyStatus').innerText = '';
});

document.getElementById('btnCancelPrivacyTop').addEventListener('click', () => privacyModal.classList.remove('active'));

document.getElementById('btnCancelPrivacy').addEventListener('click', () => privacyModal.classList.remove('active'));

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

document.addEventListener("DOMContentLoaded", () => {
    const cards = document.querySelectorAll('.glass-card, .value-mini-card, .quality-policy-shifted-card');
    
    cards.forEach(card => {
        card.style.cursor = "pointer"; 
        
        card.addEventListener('click', () => {
            openModal(card);
        });
    });
});

document.addEventListener("DOMContentLoaded", () => {
    const modalOverlay = document.getElementById('custom-glass-modal');
    const modalContent = document.getElementById('modal-dynamic-content');
    
    const cards = document.querySelectorAll('.glass-card, .value-mini-card, .quality-policy-shifted-card');
    
    cards.forEach(card => {
        card.style.cursor = "pointer"; 
        
        card.addEventListener('click', () => {                        
            modalContent.innerHTML = "";
            modalContent.innerHTML = card.innerHTML;
            modalOverlay.classList.add('active');
        });
    });

    const closeBtn = document.querySelector('.modal-close-btn');
    if (closeBtn) {
        closeBtn.addEventListener('click', (event) => {
            event.stopPropagation(); 
            closeModal();
        });
    }

    modalOverlay.addEventListener('click', () => {
        closeModal();
    });

    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') {
            closeModal();
        }
    });

    function closeModal() {
        modalOverlay.classList.remove('active');
    }
});

