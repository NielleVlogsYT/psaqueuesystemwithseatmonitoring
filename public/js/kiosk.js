const socket = io();
let currentService = '';
let currentPriority = false;
let ticketTimeoutId = null;
let kioskIdleTimeoutId = null;
let isProcessing = false;
let dialogTrigger = null;
let kioskMedia = [];
let kioskMediaIndex = 0;
let kioskMediaTimer = null;
let isKioskActive = true;
const KIOSK_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const NO_SEAT_INFO = 'Seat information unavailable';
let seatText = NO_SEAT_INFO;

const serviceNames = {
    national: { title: 'National ID', prefix: 'NID' },
    civil: { title: 'Civil Registration', prefix: 'CR' },
};

function stopIdleMedia() {
    if (kioskMediaTimer) {
        clearTimeout(kioskMediaTimer);
        kioskMediaTimer = null;
    }
    const video = document.getElementById('kioskIdleVideo');
    video.pause();
    video.onended = null;
    video.onerror = null;
}

function showIdleMedia() {
    if (!kioskMedia.length || isKioskActive) return;
    stopIdleMedia();
    const item = kioskMedia[kioskMediaIndex % kioskMedia.length];
    const screen = document.getElementById('kioskIdleScreen');
    const image = document.getElementById('kioskIdleImage');
    const video = document.getElementById('kioskIdleVideo');
    screen.hidden = false;
    document.getElementById('kioskHome').hidden = true;

    const advance = () => {
        kioskMediaIndex = (kioskMediaIndex + 1) % kioskMedia.length;
        showIdleMedia();
    };
    const skipInvalidMedia = () => {
        kioskMedia.splice(kioskMediaIndex % kioskMedia.length, 1);
        kioskMediaIndex = 0;
        updateIdleScreen();
    };

    if (item.type.startsWith('video/')) {
        image.hidden = true;
        video.hidden = false;
        video.onerror = skipInvalidMedia;
        video.onended = advance;
        video.src = item.url;
        video.load();
        const playback = video.play();
        if (playback && playback.catch) playback.catch((error) => {
            // Broken files reach onerror; switching items cancels play() with AbortError.
            if (error.name !== 'NotAllowedError') return;
            console.warn('Kiosk media video could not autoplay:', error);
            kioskMediaTimer = setTimeout(advance, 8000);
        });
        return;
    }

    video.hidden = true;
    image.hidden = false;
    image.onerror = skipInvalidMedia;
    image.src = item.url;
    kioskMediaTimer = setTimeout(advance, 8000);
}

function updateIdleScreen() {
    if (kioskMedia.length && !isKioskActive) {
        showIdleMedia();
        return;
    }
    document.getElementById('kioskIdleScreen').hidden = true;
    document.getElementById('kioskHome').hidden = false;
    stopIdleMedia();
}

function resetKioskIdleTimer() {
    if (kioskIdleTimeoutId) {
        clearTimeout(kioskIdleTimeoutId);
        kioskIdleTimeoutId = null;
    }
    if (!isKioskActive || !kioskMedia.length) return;

    kioskIdleTimeoutId = setTimeout(() => {
        kioskIdleTimeoutId = null;
        if (isProcessing) {
            resetKioskIdleTimer();
            return;
        }
        document.querySelectorAll('.popup-overlay').forEach(el => el.style.display = 'none');
        currentService = '';
        currentPriority = false;
        document.querySelectorAll('#selectionOverlay .btn').forEach(b => b.disabled = false);
        dialogTrigger = null;
        isKioskActive = false;
        updateIdleScreen();
        document.getElementById('kioskIdleScreen').focus();
    }, KIOSK_IDLE_TIMEOUT_MS);
}

function handleKioskActivity() {
    if (!isKioskActive && kioskMedia.length) {
        showKioskHome();
        return;
    }
    resetKioskIdleTimer();
}

function showKioskHome() {
    isKioskActive = true;
    updateIdleScreen();
    resetKioskIdleTimer();
}

async function loadIdleMedia() {
    try {
        const response = await fetch('/api/kiosk-media', { cache: 'no-store' });
        const data = await response.json();
        if (!response.ok || !Array.isArray(data.media)) {
            throw new Error(data.error || 'Invalid kiosk media response');
        }
        kioskMedia = data.media;
        kioskMediaIndex = 0;
        updateIdleScreen();
        resetKioskIdleTimer();
    } catch (error) {
        console.error('Unable to load kiosk idle media:', error);
    }
}

function openSelection(service) {
    isKioskActive = true;
    resetKioskIdleTimer();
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
    isKioskActive = true;
    document.querySelectorAll('#selectionOverlay .btn').forEach(b => b.disabled = false);
    updateIdleScreen();
    resetKioskIdleTimer();
    if (dialogTrigger) {
        dialogTrigger.focus();
        dialogTrigger = null;
    }
}

function requestTicket(isPriority, isUpdating = false, isLcro = false) {
    if (!currentService || isProcessing) return;
    isProcessing = true;
    resetKioskIdleTimer();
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

function setSeatText(text) {
    seatText = text;
    document.getElementById('seatStatus').textContent = text;
}

function showResult(ticketData) {
    isProcessing = false;
    resetKioskIdleTimer();
    const serviceInfo = serviceNames[ticketData.dept] || serviceNames.other;
    const resultOverlay = document.getElementById('resultOverlay');
    const resultContent = document.getElementById('resultContent');
    const seconds = ticketData.qrSvg ? 30 : 5; // scanning takes longer than reading
    const ticketLink = ticketData.qrSvg ? `
        <div class="ticket-link">
            <div class="ticket-qr">${ticketData.qrSvg}</div>
            <div>
                <p class="ticket-link-title">Scan to follow your number.</p>
                <p>Please return when 3 people are ahead of you.</p>
                <p>If you miss your call, you have 10 minutes to return.</p>
            </div>
        </div>` : '';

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
        <p class="ticket-ahead">${ticketData.aheadText}</p>
        <p class="seat-status">${seatText}</p>
        ${ticketLink}
        <p class="small text-muted mt-3">Please wait for this number to be called.<br>Resetting in ${seconds} seconds...</p>
        <button class="btn btn-outline-primary mt-2" onclick="closeAll()">Done</button>
    `;

    resultOverlay.style.display = 'flex';
    resultOverlay.querySelector('button').focus();
    
    if (ticketTimeoutId) {
        clearTimeout(ticketTimeoutId);
    }
    
    ticketTimeoutId = setTimeout(() => {
        closeAll();
    }, seconds * 1000);
}

socket.on('ticket_assigned', (data) => {
    showResult(data);
});

socket.on('kiosk_media_updated', loadIdleMedia);

socket.on('seat_status', ({ text }) => setSeatText(text));
socket.on('disconnect', () => setSeatText(NO_SEAT_INFO));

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
    resetKioskIdleTimer();
    document.querySelectorAll('#selectionOverlay .btn').forEach(b => b.disabled = false);
});

// Waking here would let the same tap press a ticket button; the idle screen's onclick wakes it.
document.addEventListener('pointerdown', resetKioskIdleTimer);
document.addEventListener('keydown', handleKioskActivity);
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

socket.on('connect', loadIdleMedia);
