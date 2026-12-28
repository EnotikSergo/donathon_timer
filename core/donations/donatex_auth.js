const crypto = require('crypto');
const {requestJson, defaultTimers} = require('./service_utils');

const BASE = 'https://donatex.gg/api/connect';
const PREFIX = 'dx-oauth:';

function credentials(value) {
    if (!value?.startsWith(PREFIX)) return null;
    try {
        const pair = JSON.parse(value.slice(PREFIX.length));
        if (pair?.clientId && pair.accessToken && pair.refreshToken && Number.isFinite(pair.expiresAt)) return pair;
    } catch {
        // Не принимаем повреждённую запись за пару токенов.
    }
    return null;
}

function dxHeaders(value) {
    const pair = credentials(value);
    return pair ? {Authorization: 'Bearer ' + pair.accessToken} : {'X-External-Token': value};
}

function createDxOAuth(deps, report, verify) {
    const {dxClientId, overlayPort, tokens, openExternal, onTokensChanged,
        timers = defaultTimers, fetch = globalThis.fetch, now = Date.now} = deps;
    const redirect = 'http://127.0.0.1:' + overlayPort + '/auth/dx';
    let pending = null;
    let expiryTimer;
    let refreshTimer;
    let generation = 0;

    function cancel() {
        generation++;
        pending = null;
        timers.clearTimeout(expiryTimer);
        timers.clearTimeout(refreshTimer);
        report({loginPending: false});
    }

    async function start() {
        try {
            if (!dxClientId) return {ok: false, error: 'Для входа в DonateX укажите client_id в настройках приложения.'};
            const verifier = crypto.randomBytes(48).toString('base64url');
            const state = crypto.randomBytes(32).toString('base64url');
            pending = {verifier, state, until: now() + 600000};
            timers.clearTimeout(expiryTimer);
            expiryTimer = timers.setTimeout(() => {
                pending = null;
                report({loginPending: false});
            }, 600000);
            expiryTimer.unref?.();
            report({loginPending: true});
            const query = new URLSearchParams({
                client_id: dxClientId, redirect_uri: redirect, response_type: 'code', state,
                scope: 'openid offline_access donations.read donations.subscribe user.read',
                code_challenge_method: 'S256',
                code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url')
            });
            await openExternal(BASE + '/authorize?' + query);
            return {ok: true};
        } catch {
            pending = null;
            timers.clearTimeout(expiryTimer);
            report({loginPending: false});
            return {ok: false, error: 'Не удалось открыть браузер.'};
        }
    }

    async function exchange(form, previous) {
        const gen = generation;
        const res = await requestJson(fetch, timers, BASE + '/token', {
            method: 'POST', headers: {'Content-Type': 'application/x-www-form-urlencoded'},
            body: new URLSearchParams(form).toString()
        });
        if (gen !== generation) return false;
        const data = res.json;
        if (!res.ok || !data?.access_token || !data.refresh_token || !Number.isFinite(Number(data.expires_in)) || !(Number(data.expires_in) > 0)) {
            if (previous && (res.status === 429 || res.status >= 500)) throw new Error('Временная ошибка DonateX');
            return false;
        }
        const value = PREFIX + JSON.stringify({
            clientId: form.client_id, accessToken: data.access_token, refreshToken: data.refresh_token,
            expiresAt: now() + Number(data.expires_in) * 1000
        });
        if (await tokens.update('donateX', value, previous) === false || gen !== generation) return false;
        await onTokensChanged();
        await verify('donateX');
        return true;
    }

    function schedule(value, retry = false) {
        timers.clearTimeout(refreshTimer);
        const pair = credentials(value);
        if (!pair) return;
        const gen = generation;
        const remaining = pair.expiresAt - now();
        refreshTimer = timers.setTimeout(async () => {
            try {
                const ok = await exchange({grant_type: 'refresh_token', client_id: pair.clientId,
                    refresh_token: pair.refreshToken}, value);
                if (!ok && gen === generation) report({status: 'invalid', message: 'Повторите вход в DonateX.'});
            } catch {
                if (gen !== generation) return;
                report({status: 'unverified', message: 'Не удалось обновить DonateX. Повтор через 30 секунд.'});
                schedule(value, true);
            }
        }, retry ? 30000 : Math.max(0, remaining - Math.min(60000, remaining / 2)));
        refreshTimer.unref?.();
    }

    const isPending = () => !!pending && now() < pending.until;

    async function callback({code, state}) {
        if (!isPending() || state !== pending.state) return {ok: false};
        const {verifier} = pending;
        pending = null;
        timers.clearTimeout(expiryTimer);
        report({loginPending: false});
        try {
            if (code && await exchange({grant_type: 'authorization_code', client_id: dxClientId,
                code, code_verifier: verifier, redirect_uri: redirect})) return {ok: true};
        } catch {
            // Не передаём содержимое ответа с токенами в браузер.
        }
        report({status: 'unverified', message: 'Вход в DonateX не завершён. Повторите авторизацию.'});
        return {ok: false};
    }

    return {start, callback, cancel, schedule, isPending};
}

module.exports = {createDxOAuth, credentials, dxHeaders};
