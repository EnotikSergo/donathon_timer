const {test} = require('node:test');
const assert = require('node:assert/strict');
const {createServiceEnv} = require('./helpers/fake_env');
const {createMemeAlerts, checkWidget} = require('../core/donations/memealerts');

const link = 'https://memealerts.com/demo/obs?obsToken=sample&mode=OBS';
const donation = {kind: 'public-donation-sent', donationCurrencyType: 'currency', donationAmount: 125};
const purchase = {kind: 'buy-currency', packValue: 500, packPrice: 349};

test('проверяет только виджеты MemeAlerts и не пересылает полный URL', async () => {
    const env = createServiceEnv();
    env.onFetch(() => ({status: 200, json: {id: 'uid'}}));
    for (const bad of ['', 'https://memealerts.com/', link.replace('OBS', 'web'),
        link.replace('.com', '.com.example'), link.replace('https:', 'http:'), link + '&obsToken=x']) {
        await assert.rejects(checkWidget(bad, env.deps.fetch));
    }
    assert.equal(env.fetchLog.length, 0);
    for (const [key, client] of [['obsToken', 'obs'], ['widget_token', 'widget']]) {
        const value = await checkWidget(link.replace('obsToken', key), env.deps.fetch);
        assert.deepEqual(value, {client, token: 'sample', userId: 'uid'});
        const req = env.fetchLog.at(-1);
        assert.equal(req.url, 'https://memealerts.com/api/user/current');
        assert.equal(req.headers.Authorization, 'Bearer sample');
        assert.equal(req.headers['X-MA-Client'], client);
    }
    env.onFetch(() => ({status: 403}));
    await assert.rejects(checkWidget(link, env.deps.fetch), /отклонена/);
});

function setup() {
    const env = createServiceEnv();
    const ctx = {amounts: [], enabled: true, statuses: [], userId: 'uid'};
    ctx.service = createMemeAlerts({
        ...env.deps,
        getCredentials: () => JSON.stringify({userId: ctx.userId, client: 'obs', token: 'sample'}),
        onDonation: value => ctx.amounts.push(value),
        isDonationModeEnabled: () => ctx.enabled,
        onStatus: s => ctx.statuses.push(s),
        state: {load: () => ctx.saved, save: data => { ctx.saved = data; }}
    });
    ctx.open = () => {
        const ws = env.sockets.at(-1);
        ws.serverOpen();
        ws.serverMessage('0{"sid":"s","pingInterval":25000,"pingTimeout":20000}');
        assert.deepEqual(JSON.parse(ws.sent[0].slice(2)), {token: 'sample', client: 'obs'});
        assert.doesNotMatch(ws.url, /sample/);
        ws.serverMessage('40{"sid":"socket"}');
        ctx.ws = ws;
    };
    ctx.send = (eventId, event, channel = ctx.userId, type = 4) =>
        ctx.ws.serverMessage('4212' + JSON.stringify([channel, {type, data: {eventId, event}}]));
    ctx.service.start();
    ctx.open();
    return {...env, ctx};
}

test('засчитывает рубли и цену пакета, исключает траты, бонусы, тесты и повторы', () => {
    const {ctx} = setup();
    ctx.send('d', donation);
    ctx.send('p', {...purchase, orderId: 'order'});
    ctx.send('same-order', {...purchase, orderId: 'order'});
    ctx.send('d', donation);
    ctx.send('p', purchase);
    ctx.send('coins', {...donation, donationCurrencyType: 'coins'});
    ctx.send('sticker', {kind: 'sticker-sent', price: 500});
    ctx.send('bonus', {kind: 'welcome-bonus-earned', packPrice: 500});
    ctx.send('test', {...purchase, paymentSystem: 'TEST'});
    ctx.send('test2', {...donation, paymentType: 'test'});
    ctx.send('foreign', {...purchase, priceCurrency: 'USD'});
    ctx.send('other', donation, 'other');
    ctx.send('edit', donation, 'uid', 13);
    ctx.send(null, purchase);
    ctx.send('missing', {...purchase, packPrice: null});
    ctx.send('bad', {...purchase, packPrice: -1});
    ctx.send('another', donation);
    assert.deepEqual(ctx.amounts, [125, 349, 125]);
    assert.doesNotMatch(JSON.stringify(ctx.saved), /sample/);
});

test('ID сохраняются при перезапуске и учитывают канал и отключение донат-режима', () => {
    const {ctx} = setup();
    ctx.send('a', donation);
    ctx.enabled = false;
    ctx.send('b', purchase);
    ctx.enabled = true;
    ctx.service.restart();
    ctx.open();
    ctx.send('a', donation);
    ctx.send('b', purchase);
    ctx.userId = 'next';
    ctx.service.restart();
    ctx.open();
    ctx.send('a', donation);
    assert.deepEqual(ctx.amounts, [125, 125]);
});

test('отвечает на ping, восстанавливает соединение и отключается при выходе', async () => {
    const {ctx, clock, sockets} = setup();
    ctx.ws.serverMessage('2');
    assert.equal(ctx.ws.sent.at(-1), '3');
    ctx.ws.serverMessage('42invalid');
    await clock.advance(47000);
    assert.equal(sockets.length, 2);
    ctx.open();
    assert.equal(ctx.statuses.at(-1), 'connected');
    ctx.service.stop();
    ctx.send('a', donation);
    await clock.advance(60000);
    assert.equal(sockets.length, 2);
    assert.deepEqual(ctx.amounts, []);
});

test('отклонённый доступ останавливает переподключения до замены ссылки', async () => {
    const {ctx, clock, sockets} = setup();
    ctx.ws.serverMessage('44{"message":"denied"}');
    await clock.advance(60000);
    assert.equal(ctx.statuses.at(-1), 'invalid');
    assert.equal(sockets.length, 1);
    ctx.service.restart();
    ctx.open();
    assert.equal(ctx.statuses.at(-1), 'connected');
});

test('повреждённое приветствие не роняет таймер, до входа платежи не обрабатываются', async () => {
    const {ctx, clock, sockets} = setup();
    ctx.service.restart();
    ctx.ws = sockets.at(-1);
    ctx.ws.serverOpen();
    ctx.send('a', donation);
    ctx.ws.serverMessage('0{');
    await clock.advance(1500);
    ctx.open();
    ctx.send('b', purchase);
    assert.deepEqual(ctx.amounts, [349]);
});
