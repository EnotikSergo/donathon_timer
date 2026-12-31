const ipcRenderer = window.controlBridge;

const toggleBtn = document.getElementById('togglePanelBtn');
const sleepToggle = document.getElementById('sleepModeToggle');
const donationToggle = document.getElementById('donationModeToggle');
const showRubPerHourToggle = document.getElementById('showRubPerHourToggle');
const rubPerHourInput = document.getElementById('rubPerHourInput');
const dynamicPriceToggle = document.getElementById('dynamicPriceToggle');
const goalHoursInput = document.getElementById('goalHoursInput');
const goalToggleBtn = document.getElementById('goalToggleBtn');
const dynamicPriceStepInput = document.getElementById('dynamicPriceStepInput');
const serviceSelect = document.getElementById('serviceSelect');
const boostyBlogRow = document.getElementById('boostyBlogRow');
const boostyBlogInput = document.getElementById('boostyBlogInput');
const memeAlertsRow = document.getElementById('memeAlertsRow');
const memeAlertsUrl = document.getElementById('memeAlertsUrl');
const requestTokenBtn = document.getElementById('requestTokenBtn');
const logoutBtn = document.getElementById('logoutBtn');
const boostyCheckBtn = document.getElementById('boostyCheckBtn');
const tokenStatus = document.getElementById('tokenStatus');

let authTokens = {};
let isGoalActiveLocal = false;

goalToggleBtn.addEventListener('click', () => {
    if (!isGoalActiveLocal) {
        const hours = parseFloat(goalHoursInput.value);
        if (isNaN(hours) || hours <= 0) return;
        ipcRenderer.send('goal:activate', {hours});
    } else {
        ipcRenderer.send('goal:deactivate');
    }
});

ipcRenderer.on('goal:status', (_e, active, hours) => {
    if (active && hours) goalHoursInput.value = hours;
    isGoalActiveLocal = active;
    if (active) {
        goalToggleBtn.innerText = 'Остановить сбор';
        goalToggleBtn.style.setProperty('background', '#dc3545');
        goalHoursInput.disabled = true;
    } else {
        goalToggleBtn.innerText = 'Активировать сбор';
        goalToggleBtn.removeAttribute('style');
        goalHoursInput.disabled = false;
    }
});

const indicators = {
    DA: document.getElementById('status-da'),
    DX: document.getElementById('status-dx'),
    BY: document.getElementById('status-by'),
    MA: document.getElementById('status-ma')
};

toggleBtn.addEventListener('click', () => {
    ipcRenderer.send('control:toggle');
});

function apply(s) {
    if (!s) return;

    if (typeof s.sleepModeEnabled !== 'undefined')
        sleepToggle.checked = !!s.sleepModeEnabled;

    if (typeof s.donationModeEnabled !== 'undefined')
        donationToggle.checked = !!s.donationModeEnabled;

    if (typeof s.showRubPerHour !== 'undefined')
        showRubPerHourToggle.checked = !!s.showRubPerHour;

    if (typeof s.baseRubPerHour !== 'undefined') {
        rubPerHourInput.value = Math.round(s.baseRubPerHour);
    }

    if (typeof s.dynamicPriceStep !== 'undefined') {
        dynamicPriceStepInput.value = Math.round(s.dynamicPriceStep);
    }

    if (typeof s.dynamicPriceIncreaseEnabled !== 'undefined')
        dynamicPriceToggle.checked = !!s.dynamicPriceIncreaseEnabled;
}

ipcRenderer.invoke('settings:get').then(apply);
ipcRenderer.on('settings:update', (_e, s) => apply(s));

sleepToggle.addEventListener('change', () =>
    ipcRenderer.send('settings:set', {sleepModeEnabled: sleepToggle.checked})
);

donationToggle.addEventListener('change', () =>
    ipcRenderer.send('settings:set', {donationModeEnabled: donationToggle.checked})
);

showRubPerHourToggle.addEventListener('change', () =>
    ipcRenderer.send('settings:set', {showRubPerHour: showRubPerHourToggle.checked})
);

rubPerHourInput.addEventListener('input', () => {
    const rub = parseFloat(rubPerHourInput.value);
    if (!isNaN(rub) && rub > 0) {
        ipcRenderer.send('settings:set', {baseRubPerHour: rub});
    }
});

dynamicPriceStepInput.addEventListener('input', () => {
    const step = parseFloat(dynamicPriceStepInput.value);
    if (!isNaN(step) && step > 0) {
        ipcRenderer.send('settings:set', { dynamicPriceStep: step });
    }
});

dynamicPriceToggle.addEventListener('change', () =>
    ipcRenderer.send('settings:set', {dynamicPriceIncreaseEnabled: dynamicPriceToggle.checked})
);

function setIndicator(system, state) {
    const el = indicators[system];
    if (!el) return;

    el.classList.remove('green', 'red', 'black');

    switch (state) {
        case 'connected':
            el.classList.add('green');
            break;
        case 'invalid':
        case 'storageError':
        case 'error':
            el.classList.add('red');
            break;
        default:
            el.classList.add('black');
    }
}

ipcRenderer.on('donation:status', (_e, {system, status}) => {
    setIndicator(system, status);
});

ipcRenderer.invoke('donation:get-statuses').then((statuses) => {
    for (const [system, status] of Object.entries(statuses || {})) setIndicator(system, status);
});

const STATUS_COLORS = {ok: '#2ecc71', error: '#e74c3c', warning: '#f1c40f', info: ''};

let accounts = null;
let localStatus = null;

function showTokenStatus(text, kind = 'ok') {
    if (!tokenStatus) return;
    tokenStatus.textContent = text;
    tokenStatus.style.color = STATUS_COLORS[kind] || '';
}

function accountStatusText(service) {
    const a = accounts && accounts[service];
    if (!a) return null;

    if (a.loginPending) {
        return {text: 'Ожидание входа в браузере…', kind: 'warning'};
    }
    switch (a.status) {
        case 'checking':
            return {text: 'Проверка токена…', kind: 'info'};
        case 'ok':
            if (a.warning) return {text: a.warning, kind: 'warning'};
            return {text: a.name ? `Подключено: ${a.name}` : 'Подключено', kind: 'ok'};
        case 'invalid':
            return {text: a.message || 'Нужна авторизация', kind: 'error'};
        case 'unverified':
            return {text: a.message || 'Токен не проверен', kind: 'warning'};
        default:
            return {text: '', kind: 'info'};
    }
}

function renderTokenStatus() {
    const service = serviceSelect.value;
    if (localStatus && localStatus.service === service) {
        showTokenStatus(localStatus.text, localStatus.kind);
        return;
    }
    const status = accountStatusText(service);
    if (status) showTokenStatus(status.text, status.kind);
}

function setLocalStatus(text, kind) {
    localStatus = text ? {service: serviceSelect.value, text, kind} : null;
    renderTokenStatus();
}

const SERVICE_NAMES = {donationAlerts: 'DonationAlerts', donateX: 'DonateX', boosty: 'Boosty', memeAlerts: 'MemeAlerts'};

function storedBoostyBlog() {
    try {
        return JSON.parse(authTokens.boosty || '{}').blog || '';
    } catch (e) {
        return '';
    }
}

function updateLogoutButton() {
    const service = serviceSelect.value;
    logoutBtn.textContent = service === 'memeAlerts' ? 'Отключить MemeAlerts' : `Выйти из ${SERVICE_NAMES[service] || 'сервиса'}`;
    logoutBtn.disabled = service !== 'boosty' && !authTokens[service];
    boostyCheckBtn.hidden = service !== 'boosty';
    boostyCheckBtn.disabled = !authTokens.boosty;
}

function formatDuration(seconds) {
    const total = Math.max(0, Math.round(seconds));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (h) return m ? `${h} ч ${m} мин` : `${h} ч`;
    if (m) return s ? `${m} мин ${s} с` : `${m} мин`;
    return `${s} с`;
}

function formatDate(unixSeconds) {
    if (!unixSeconds) return '';
    const d = new Date(unixSeconds * 1000);
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatBoostyInspection(r) {
    const lines = [`Блог ${r.blog}: уровней подписки — ${r.levels.length}, цена часа ${r.rublesPerHour} ₽`];
    if (r.lastDonation) {
        const from = r.lastDonation.name ? ` от ${r.lastDonation.name}` : '';
        lines.push(`Последний донат: ${r.lastDonation.amount} ₽${from} (${formatDate(r.lastDonation.createdAt)}) → добавил бы ${formatDuration(r.lastDonation.seconds)}`);
    } else {
        lines.push('Донатов пока нет');
    }
    if (r.lastSubscription) {
        const sub = r.lastSubscription;
        const renewal = sub.kind === 'renewal';
        const level = sub.levelName ? ` «${sub.levelName}»` : '';
        const title = renewal ? 'Последнее продление' : 'Последняя подписка';
        const verb = renewal ? 'добавило бы' : 'добавила бы';
        lines.push(`${title}${level}: ${sub.amount} ₽ (${formatDate(sub.createdAt)}) → ${verb} ${formatDuration(sub.seconds)}`);
    } else {
        lines.push('Подписок и продлений за 90 дней нет');
    }
    lines.push('Время не добавлено — это только проверка');
    for (const w of r.warnings || []) lines.push(`⚠ ${w}`);
    return lines.join('\n');
}

function updateServicePanel() {
    const service = serviceSelect.value;
    memeAlertsRow.hidden = service !== 'memeAlerts';
    memeAlertsUrl.value = '';
    requestTokenBtn.textContent = service === 'memeAlerts' ? 'Подключить MemeAlerts' : 'Запросить токен';
    boostyBlogRow.hidden = service !== 'boosty';
    if (service === 'boosty' && authTokens.boosty) boostyBlogInput.value = storedBoostyBlog();
    localStatus = null;
    renderTokenStatus();
    updateLogoutButton();
}

async function loadAuthTokens() {
    try {
        authTokens = await ipcRenderer.invoke('auth-tokens:get');
        updateServicePanel();
    } catch (e) {
        console.error('[auth] Не удалось загрузить токены:', e);
        setLocalStatus('Не удалось загрузить токены', 'error');
    }
}

serviceSelect.addEventListener('change', updateServicePanel);

requestTokenBtn.addEventListener('click', async () => {
    if (serviceSelect.value === 'memeAlerts') {
        const url = memeAlertsUrl.value.trim();
        if (!url) return setLocalStatus('Вставьте ссылку на OBS-виджет MemeAlerts.', 'error');
        requestTokenBtn.disabled = true;
        logoutBtn.disabled = true;
        setLocalStatus('Проверяем ссылку…', 'info');
        try {
            const result = await ipcRenderer.invoke('auth:ma-connect', url);
            if (serviceSelect.value !== 'memeAlerts') return;
            if (result.ok) memeAlertsUrl.value = '';
            setLocalStatus(result.ok ? '' : result.error, 'error');
        } catch {
            if (serviceSelect.value === 'memeAlerts') setLocalStatus('Ошибка подключения MemeAlerts.', 'error');
        } finally {
            requestTokenBtn.disabled = false;
            updateLogoutButton();
        }
    } else if (serviceSelect.value === 'donationAlerts') {
        const result = await ipcRenderer.invoke('auth:da-login');
        if (result && result.ok) {
            setLocalStatus('');
        } else {
            setLocalStatus((result && result.error) || 'Не удалось начать вход', 'error');
        }
    } else if (serviceSelect.value === 'boosty') {
        if (!boostyBlogInput.value.trim()) {
            setLocalStatus('Сначала укажите блог Boosty', 'error');
            return;
        }
        requestTokenBtn.disabled = true;
        setLocalStatus('Войдите в Boosty в открывшемся окне. Оно закроется само после входа', 'warning');
        try {
            const result = await ipcRenderer.invoke('auth:boosty-login', boostyBlogInput.value.trim());
            setLocalStatus(result && result.ok ? '' : ((result && result.error) || 'Не удалось войти в Boosty'), result && result.ok ? 'info' : 'error');
        } finally {
            requestTokenBtn.disabled = false;
        }
    } else {
        setLocalStatus('');
        const result = await ipcRenderer.invoke('auth:dx-login');
        if (serviceSelect.value !== 'donateX') return;
        if (!result.ok) setLocalStatus(result.error, 'error');
    }
});

boostyCheckBtn.addEventListener('click', async () => {
    boostyCheckBtn.disabled = true;
    setLocalStatus('Запрашиваю данные Boosty…', 'info');
    try {
        const result = await ipcRenderer.invoke('boosty:inspect');
        if (result && result.ok) {
            setLocalStatus(formatBoostyInspection(result), result.warnings && result.warnings.length ? 'warning' : 'ok');
            tokenStatus.scrollIntoView({block: 'nearest'});
        } else {
            setLocalStatus((result && result.error) || 'Не удалось проверить Boosty', 'error');
        }
    } catch (e) {
        console.error('[auth] Ошибка проверки Boosty:', e);
        setLocalStatus('Не удалось проверить Boosty', 'error');
    } finally {
        boostyCheckBtn.disabled = !authTokens.boosty;
    }
});

logoutBtn.addEventListener('click', async () => {
    const service = serviceSelect.value;
    if (service !== 'boosty' && !authTokens[service]) return;

    logoutBtn.disabled = true;
    try {
        const result = await ipcRenderer.invoke('auth:logout', service);
        if (result && result.ok) {
            authTokens[service] = '';
            if (service === 'memeAlerts') memeAlertsUrl.value = '';
            setLocalStatus(service === 'donationAlerts'
                ? 'Токен удалён. Полностью отозвать доступ можно в настройках DonationAlerts'
                : service === 'boosty' ? 'Сессия Boosty очищена'
                    : service === 'memeAlerts' ? 'Ссылка удалена из программы' : 'Токен удалён из программы', 'info');
        } else {
            setLocalStatus((result && result.error) || 'Не удалось выйти', 'error');
        }
    } catch (e) {
        console.error('[auth] Ошибка выхода:', e);
        setLocalStatus('Не удалось выйти', 'error');
    } finally {
        updateLogoutButton();
    }
});

ipcRenderer.on('auth-tokens:changed', (_e, tokens) => {
    const previous = authTokens;
    authTokens = tokens || {};
    const service = serviceSelect.value;
    if ((previous[service] || '') !== (authTokens[service] || '')) {
        if (service === 'boosty' && authTokens.boosty) boostyBlogInput.value = storedBoostyBlog();
    }
    if (service === 'donationAlerts' && authTokens.donationAlerts && previous.donationAlerts !== authTokens.donationAlerts) {
        localStatus = null;
    }
    renderTokenStatus();
    updateLogoutButton();
});

ipcRenderer.invoke('accounts:get').then((a) => {
    accounts = a;
    renderTokenStatus();
});
ipcRenderer.on('accounts:update', (_e, a) => {
    accounts = a;
    renderTokenStatus();
});

loadAuthTokens();
