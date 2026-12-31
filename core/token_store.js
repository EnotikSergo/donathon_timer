const fs = require('fs');
const {writeFileAtomic, readTextFile} = require('./storage');

const AUTH_SERVICES = ['donationAlerts', 'donateX', 'boosty', 'memeAlerts'];

function pickKnownTokens(obj) {
    const result = {};
    for (const service of AUTH_SERVICES) {
        if (obj && typeof obj[service] === 'string' && obj[service]) result[service] = obj[service];
    }
    return result;
}

function createTokenStore({tokensPath, metaPath, safeStorage, isReady}) {
    let queue = Promise.resolve();

    function serialized(fn) {
        const run = queue.then(fn, fn);
        queue = run.catch(() => {});
        return run;
    }

    async function canEncrypt() {
        try {
            return isReady() && await safeStorage.isAsyncEncryptionAvailable();
        } catch {
            return false;
        }
    }

    async function readFile(file = tokensPath) {
        const raw = readTextFile(file);
        if (raw === null) return {tokens: {}, encrypted: false, shouldReEncrypt: false};

        const parsed = JSON.parse(raw);
        if (parsed && parsed.encrypted === true) {
            if (!await canEncrypt()) throw new Error('Шифрование недоступно, токены прочитать нельзя');
            const {result, shouldReEncrypt} = await safeStorage.decryptStringAsync(Buffer.from(parsed.data, 'base64'));
            return {tokens: pickKnownTokens(JSON.parse(result)), encrypted: true, shouldReEncrypt: !!shouldReEncrypt};
        }
        return {tokens: pickKnownTokens(parsed), encrypted: false, shouldReEncrypt: false};
    }

    async function write(all) {
        const tokens = pickKnownTokens(all);
        if (!await canEncrypt()) throw new Error('Без шифрования запись токенов запрещена');
        const payload = {
            version: 1,
            encrypted: true,
            data: (await safeStorage.encryptStringAsync(JSON.stringify(tokens))).toString('base64')
        };
        writeFileAtomic(tokensPath, JSON.stringify(payload, null, 2));
    }

    function read() {
        return serialized(async () => {
            try {
                return (await readFile()).tokens;
            } catch (e) {
                console.error('[auth] Не удалось прочитать токены:', e);
                return {};
            }
        });
    }

    function update(service, token, expected) {
        return serialized(async () => {
            const {tokens} = await readFile();
            if (expected !== undefined && tokens[service] !== expected) return false;
            tokens[service] = token;
            await write(tokens);
            return true;
        });
    }

    function remove(service) {
        return serialized(async () => {
            const {tokens} = await readFile();
            delete tokens[service];
            await write(tokens);
        });
    }

    function importLegacy(file) {
        return serialized(async () => {
            if (fs.existsSync(tokensPath) || !fs.existsSync(file)) return;
            const {tokens} = await readFile(file);
            await write(tokens);
        });
    }

    function upgradeEncryption() {
        return serialized(async () => {
            try {
                if (!fs.existsSync(tokensPath)) return;
                const {tokens, encrypted, shouldReEncrypt} = await readFile();
                if ((!encrypted || shouldReEncrypt) && await canEncrypt()) {
                    await write(tokens);
                    console.log(encrypted ? '[auth] Токены перешифрованы новым ключом' : '[auth] Токены зашифрованы');
                }
            } catch (e) {
                console.error('[auth] Не удалось обновить хранилище токенов:', e);
            }
        });
    }

    function readMeta() {
        try {
            const raw = readTextFile(metaPath);
            return raw === null ? {} : (JSON.parse(raw) || {});
        } catch (e) {
            console.error('[auth] Не удалось прочитать данные аккаунтов:', e);
            return {};
        }
    }

    function writeMeta(data) {
        writeFileAtomic(metaPath, JSON.stringify(data, null, 2));
    }

    return {read, update, remove, importLegacy, upgradeEncryption, readMeta, writeMeta};
}

module.exports = {createTokenStore, AUTH_SERVICES};
