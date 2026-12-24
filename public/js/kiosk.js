const socket = io();
let currentService = '';
let currentPriority = false;
let ticketTimeoutId = null;
let isProcessing = false;
let dialogTrigger = null;

const serviceNames = {
    national: { title: 'National ID', prefix: 'NID' },
    civil: { title: 'Civil Registration', prefix: 'CR' },
};

function openSelection(service) {
    currentService = service;
    document.getElementById('updatingTicketButton').style.display = service === 'national' ? 'block' : 'none';
    document.getElementById('lcroTicketButton').style.display = service === 'civil' ? 'block' : 'none';
    const overlay = document.getElementById('selectionOverlay');
    dialogTrigger = document.activeElement;
    overlay.style.display = 'flex';
    const firstOption = Array.from(overlay.querySelectorAll('button')).find(button => getComputedStyle(button).display !== 'none');
    if (firstOption) firstOption.focus();
}

function closeAll() {
    if (ticketTimeoutId) {
        clearTimeout(ticketTimeoutId);
        ticketTimeoutId = null;
    }
    document.querySelectorAll('.popup-overlay').forEach(el => el.style.display = 'none');
    currentService = '';
    currentPriority = false;
    isProcessing = false;
    document.querySelectorAll('#selectionOverlay .btn').forEach(b => b.disabled = false);
    if (dialogTrigger) {
        dialogTrigger.focus();
        dialogTrigger = null;
    }
}

function requestTicket(isPriority, isUpdating = false, isLcro = false) {
    if (!currentService || isProcessing) return;
    isProcessing = true;
    currentPriority = isPriority;

    if (ticketTimeoutId) {
        clearTimeout(ticketTimeoutId);
        ticketTimeoutId = null;
    }

    document.querySelectorAll('#selectionOverlay .btn').forEach(b => b.disabled = true);

    socket.emit('issue_ticket', {
        dept: currentService,
        isPriority: isPriority,
        isUpdating: isUpdating,
        isLcro: isLcro
    });

    document.getElementById('selectionOverlay').style.display = 'none';
}

function showResult(ticketData) {
    const serviceInfo = serviceNames[ticketData.dept] || serviceNames.other;
    const resultOverlay = document.getElementById('resultOverlay');
    const resultContent = document.getElementById('resultContent');

    resultContent.innerHTML = `
        <div class="text-success mb-3">
            <i class="fas fa-check-circle fa-3x"></i>
        </div>
        <h3 class="font-weight-bold">Ticket Issued!</h3>
        <p class="text-muted mb-0">${serviceInfo.title}</p>
        <p class="badge ${ticketData.isPriority ? 'badge-danger' : (ticketData.isUpdating ? 'badge-warning' : (ticketData.isLcro ? 'badge-info' : 'badge-primary'))}">${ticketData.isPriority ? 'Priority Lane' : (ticketData.isUpdating ? 'Follow Up' : (ticketData.isLcro ? 'LCRO' : 'Regular Lane'))}</p>
        <div class="ticket-receipt">
            <small class="text-muted d-block mb-1">YOUR QUEUE NUMBER</small>
            <span class="ticket-label-large">${ticketData.label}</span>
        </div>
        <p class="small text-muted mt-3">Please wait for this number to be called.<br>Resetting in 5 seconds...</p>
        <button class="btn btn-outline-primary mt-2" onclick="closeAll()">Done</button>
    `;

    resultOverlay.style.display = 'flex';
    resultOverlay.querySelector('button').focus();
    
    if (ticketTimeoutId) {
        clearTimeout(ticketTimeoutId);
    }
    
    ticketTimeoutId = setTimeout(() => {
        closeAll();
    }, 5000);
}

socket.on('ticket_assigned', (data) => {
    showResult(data);
});

socket.on('ticket_error', (err) => {
    const msg = err && err.error ? err.error : (err && err.message) || 'Ticket request failed';
    const resultOverlay = document.getElementById('resultOverlay');
    const resultContent = document.getElementById('resultContent');
    resultContent.innerHTML = `
        <div class="text-danger mb-3">
            <i class="fas fa-exclamation-triangle fa-3x"></i>
        </div>
        <h3 class="font-weight-bold">Request Failed</h3>
        <p class="text-muted mb-3">${msg}</p>
        <button class="btn btn-outline-primary mt-2" onclick="closeAll()">OK</button>
    `;
    resultOverlay.style.display = 'flex';
    resultOverlay.querySelector('button').focus();
    isProcessing = false;
    document.querySelectorAll('#selectionOverlay .btn').forEach(b => b.disabled = false);
});

document.addEventListener('keydown', (event) => {
    const overlay = Array.from(document.querySelectorAll('.popup-overlay')).find(item => item.style.display === 'flex');
    if (!overlay) return;

    if (event.key === 'Escape') {
        event.preventDefault();
        closeAll();
        return;
    }

    if (event.key !== 'Tab') return;
    const focusable = Array.from(overlay.querySelectorAll('button:not(:disabled)'))
        .filter(button => getComputedStyle(button).display !== 'none');
    if (!focusable.length) return;

    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (!overlay.contains(document.activeElement) || (event.shiftKey && document.activeElement === first)) {
        event.preventDefault();
        last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
    }
});

document.querySelectorAll('.popup-overlay').forEach(overlay => {
    overlay.addEventListener('click', event => {
        if (event.target === overlay) closeAll();
    });
});
