const {createBackoff, createIdSet, createStatusReporter, defaultTimers} = require('./service_utils');

const SOCKET = 'wss://memealerts.com/socket.io/?clientId=meme-alerts-client&EIO=4&transport=websocket';

async function checkWidget(raw, fetch = globalThis.fetch) {
    const invalid = new Error('Вставьте полную ссылку OBS-виджета с memealerts.com.');
    if (typeof raw !== 'string' || raw.length > 16384) throw invalid;
    let url;
    try {
        url = new URL(raw);
    } catch {
        throw invalid;
    }
    const params = url.searchParams;
    const tokens = [...params.getAll('obsToken'), ...params.getAll('widget_token')];
    if (url.origin !== 'https://memealerts.com' || url.username || url.password ||
        params.get('mode')?.toLowerCase() !== 'obs' || tokens.length !== 1 ||
        !/^[!-~]{1,8192}$/.test(tokens[0])) throw invalid;

    const client = params.has('widget_token') ? 'widget' : 'obs';
    const token = tokens[0];
    let res;
    let profile;
    try {
        res = await fetch('https://memealerts.com/api/user/current', {
            headers: {Authorization: 'Bearer ' + token, 'X-MA-Client': client},
            redirect: 'error', signal: AbortSignal.timeout(8000)
        });
        if (res.ok) profile = await res.json();
    } catch {
        throw new Error('Нет ответа от MemeAlerts. Повторите подключение.');
    }
    if (res.status === 401 || res.status === 403) throw new Error('Ссылка отклонена. Скопируйте новую ссылку виджета.');
    if (!profile?.id || !['string', 'number'].includes(typeof profile.id)) throw new Error('MemeAlerts не подтвердил профиль виджета.');
    return {client, token, userId: String(profile.id)};
}

function payment(event) {
    if (event.fromArchive || (event.priceCurrency && event.priceCurrency !== 'RUB')) return null;
    const price = event.kind === 'buy-currency' ? event.packPrice : event.donationAmount;
    if (typeof price !== 'number' && typeof price !== 'string') return 0;
    const amount = Number(price);
    return Number.isFinite(amount) && amount > 0 ? amount : 0;
}

function eventTime(event) {
    const value = event.timestamp ?? event.createdAt;
    const time = Number(value);
    if (!Number.isFinite(time)) return Date.parse(value);
    return time < 1e12 ? time * 1000 : time;
}

function createMemeAlerts({getCredentials, onDonation, onStatus, state, isDonationModeEnabled,
    fetch = globalThis.fetch, now = Date.now,
    WebSocket: WS = globalThis.WebSocket, timers = defaultTimers, random = Math.random}) {
    const status = createStatusReporter(onStatus);
    const backoff = createBackoff({timers, random});
    let socket;
    let watchdog;
    let processed;
    let historyTimer;
    let startedAt;
    let pending;
    let ignored;

    function receive(userId, event, eventId, created) {
        const cash = event?.kind === 'public-donation-sent' && event.donationCurrencyType === 'currency';
        if (!cash && event?.kind !== 'buy-currency') return;
        const ids = [eventId, event._id, event.id].filter(id => id && ['string', 'number'].includes(typeof id));
        if (!ids.length) return isDonationModeEnabled();
        const keys = ids.map(id => userId + ':event:' + id);
        const order = event.orderId || event.paymentId;
        if (order) keys.push(userId + ':order:' + order);
        if (keys.some(processed.has) || keys.some(ignored.has)) return;
        if (!created && !keys.some(pending.has) && !(eventTime(event) >= startedAt)) return;
        const amount = payment(event);
        if (amount === null || (!amount && !isDonationModeEnabled())) {
            keys.forEach(ignored.add);
            return;
        }
        if (!amount) {
            if (created) keys.forEach(pending.add);
            return true;
        }
        keys.forEach(processed.add);
        try {
            state.save({processedIds: processed.toArray()});
        } catch {
            console.error('[MA] Не удалось сохранить историю начислений');
            status.set('storageError');
        }
        if (isDonationModeEnabled()) onDonation(amount, {service: 'memeAlerts', id: String(ids[0])});
    }

    function close() {
        timers.clearTimeout(watchdog);
        timers.clearTimeout(historyTimer);
        if (!socket) return;
        const ws = socket;
        socket = null;
        ws.onclose = ws.onerror = ws.onmessage = null;
        ws.close();
    }

    function connect() {
        const raw = getCredentials();
        if (!raw) return status.set('disconnected');
        let credentials;
        try {
            credentials = JSON.parse(raw);
        } catch {
            return status.set('invalid');
        }
        const {token, client, userId} = credentials || {};
        if (!token || !userId || !['widget', 'obs'].includes(client)) return status.set('invalid');

        function retry() {
            close();
            status.set('error');
            backoff.schedule(connect);
        }

        function arm(delay) {
            timers.clearTimeout(watchdog);
            watchdog = timers.setTimeout(retry, delay);
        }

        try {
            status.set('connecting');
            socket = new WS(SOCKET);
        } catch {
            return retry();
        }
        const ws = socket;
        let checking = false;
        let queued = false;
        async function checkPayments(urgent = false) {
            if (checking) {
                queued = true;
                return;
            }
            timers.clearTimeout(historyTimer);
            checking = true;
            let events;
            try {
                const res = await fetch('https://memealerts.com/api/event/by/' + encodeURIComponent(userId), {
                    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
                    headers: {Authorization: 'Bearer ' + token, 'X-MA-Client': client, 'Content-Type': 'application/json'},
                    body: JSON.stringify({limit: 100, filters: [0, 9]})
                });
                if (res.ok) events = await res.json();
            } catch {
                events = null;
            }
            if (ws !== socket) return;
            checking = false;
            const ok = Array.isArray(events);
            const delay = ok ? (urgent ? 1000 : 5000) : 60000;
            historyTimer = timers.setTimeout(checkPayments, delay);
            if (ok) {
                for (const event of events.reverse()) receive(userId, event, null, false);
            }
            if (queued) {
                queued = false;
                if (ok && ws === socket) checkPayments(true);
            }
        }
        let heartbeat = 45000;
        let connected = false;
        arm(15000);
        ws.onclose = ws.onerror = retry;
        ws.onmessage = ({data}) => {
            if (ws !== socket || typeof data !== 'string') return;
            if (data.startsWith('0{')) {
                let hello;
                try {
                    hello = JSON.parse(data.slice(1));
                } catch {
                    return retry();
                }
                const delay = hello.pingInterval + hello.pingTimeout;
                if (Number.isFinite(delay) && delay > 0) heartbeat = delay;
                if (ws.readyState === 1) ws.send('40' + JSON.stringify({token, client}));
            } else if (data === '2') {
                if (ws.readyState === 1) ws.send('3');
                if (connected) arm(heartbeat);
            } else if (!connected && data.startsWith('40')) {
                connected = true;
                backoff.reset();
                arm(heartbeat);
                status.set('connected');
                checkPayments();
            } else if (data.startsWith('44')) {
                close();
                status.set('invalid');
            } else if (data === '1' || data === '41') {
                retry();
            } else if (connected && /^42\d*\[/.test(data)) {
                let packet;
                try {
                    packet = JSON.parse(data.slice(data.indexOf('[')));
                } catch {
                    return;
                }
                const [channel, message] = packet;
                if (channel !== userId || ![4, 13].includes(message?.type)) return;
                const needsPrice = receive(userId, message.data?.event, message.data?.eventId, message.type === 4);
                if (needsPrice) checkPayments(true);
            }
        };
    }

    function stop() {
        backoff.cancel();
        close();
        status.set('disconnected');
    }

    function start() {
        stop();
        backoff.reset();
        startedAt = now();
        pending = createIdSet(100);
        ignored = createIdSet(5000);
        const saved = state.load();
        processed = createIdSet(5000, Array.isArray(saved?.processedIds) ? saved.processedIds : []);
        connect();
    }

    return {start, restart: start, stop};
}

module.exports = {createMemeAlerts, checkWidget};
