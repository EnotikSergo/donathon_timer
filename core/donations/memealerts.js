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
    if (!event || event.isTest || event.isTestPayment || event.fromArchive || event.paymentSystem === 'TEST' ||
        event.paymentType === 'test' || (event.priceCurrency && event.priceCurrency !== 'RUB')) return 0;
    let price;
    if (event.kind === 'public-donation-sent' && event.donationCurrencyType === 'currency') {
        price = event.donationAmount;
    } else if (event.kind === 'buy-currency') {
        price = event.packPrice;
    }
    if (typeof price !== 'number' && typeof price !== 'string') return 0;
    const amount = Number(price);
    return Number.isFinite(amount) && amount > 0 ? amount : 0;
}

function createMemeAlerts({getCredentials, onDonation, onStatus, state, isDonationModeEnabled,
    WebSocket: WS = globalThis.WebSocket, timers = defaultTimers, random = Math.random}) {
    const status = createStatusReporter(onStatus);
    const backoff = createBackoff({timers, random});
    let socket;
    let watchdog;
    let processed;

    function receive(userId, message) {
        if (message?.type !== 4) return;
        const {event, eventId} = message.data || {};
        const amount = payment(event);
        if (!amount) return;
        const id = eventId || event.id || event._id;
        if (!id || !['string', 'number'].includes(typeof id)) return;
        const keys = [userId + ':event:' + id];
        const order = event.orderId || event.paymentId;
        if (order) keys.push(userId + ':order:' + order);
        if (keys.some(processed.has)) return;
        keys.forEach(processed.add);
        try {
            state.save({processedIds: processed.toArray()});
        } catch {
            console.error('[MA] Не удалось сохранить историю начислений');
            status.set('storageError');
        }
        if (isDonationModeEnabled()) onDonation(amount, {service: 'memeAlerts', id: String(id)});
    }

    function close() {
        timers.clearTimeout(watchdog);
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
            } else if (data.startsWith('40')) {
                connected = true;
                backoff.reset();
                arm(heartbeat);
                status.set('connected');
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
                if (packet[0] === userId) receive(userId, packet[1]);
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
        const saved = state.load();
        processed = createIdSet(5000, Array.isArray(saved?.processedIds) ? saved.processedIds : []);
        connect();
    }

    return {start, restart: start, stop};
}

module.exports = {createMemeAlerts, checkWidget};
