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

function setup(history = []) {
    const env = createServiceEnv();
    env.onFetch(() => ({status: 201, json: [...history]}));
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

test('получает цену покупки из обновления и истории, не начисляет за число коинов', async () => {
    const history = [];
    const {ctx, clock, fetchLog} = setup(history);
    await clock.flush();
    const req = fetchLog[0];
    assert.equal(req.url, 'https://memealerts.com/api/event/by/uid');
    assert.equal(req.method, 'POST');
    assert.deepEqual(JSON.parse(req.body), {limit: 100, filters: [0, 9]});
    assert.equal(req.headers['X-MA-Client'], 'obs');
    assert.equal(req.headers.Authorization, 'Bearer sample');
    ctx.send('a', {...purchase, packPrice: undefined});
    ctx.send('b', {...purchase, packPrice: undefined});
    assert.deepEqual(ctx.amounts, []);
    ctx.send('a', purchase, 'uid', 13);
    ctx.send('old', {...purchase, timestamp: clock.now() - 1}, 'uid', 13);
    assert.deepEqual(ctx.amounts, [349]);
    history.push({...purchase, _id: 'a'}, {...purchase, _id: 'b', packPrice: '199'});
    await clock.advance(20000);
    ctx.send('b', purchase);
    assert.deepEqual(ctx.amounts, [349, 199]);
});

test('запрашивает цену сразу по сигналу покупки и не дублирует начисление', async () => {
    const history = [];
    const {ctx, clock, fetchLog} = setup(history);
    await clock.flush();
    ctx.send('paid', purchase);
    ctx.send('cash', donation);
    assert.equal(fetchLog.length, 1);
    history.push({...purchase, _id: 'p', paymentSystem: 'TEST'});
    ctx.send('p', {...purchase, packPrice: undefined});
    await clock.flush();
    assert.equal(fetchLog.length, 2);
    assert.deepEqual(ctx.amounts, [349, 125, 349]);
    ctx.send('p', purchase, 'uid', 13);
    await clock.advance(5000);
    assert.deepEqual(ctx.amounts, [349, 125, 349]);
});

test('объединяет сигналы во время запроса и повторяет проверку через секунду', async () => {
    const history = [];
    const {ctx, clock, fetchLog} = setup(history);
    ctx.send('a', {...purchase, packPrice: 0});
    ctx.send('b', {...purchase, packPrice: undefined});
    assert.equal(fetchLog.length, 1);
    await clock.flush();
    assert.equal(fetchLog.length, 2);
    history.push({...purchase, _id: 'a'}, {...purchase, _id: 'b'});
    await clock.advance(1000);
    assert.deepEqual(ctx.amounts, [349, 349]);
    assert.equal(fetchLog.length, 3);
});

test('без уведомления сокета находит покупку за один резервный интервал', async () => {
    const history = [];
    const {ctx, clock} = setup(history);
    history.push({...purchase, _id: 'missed', timestamp: clock.now()});
    await clock.advance(5000);
    assert.deepEqual(ctx.amounts, [349]);
});

test('поздняя цена не активирует покупку из выключенного донат-режима', async () => {
    const history = [];
    const {ctx, clock} = setup(history);
    ctx.enabled = false;
    ctx.send('skip', {...purchase, packPrice: undefined});
    ctx.enabled = true;
    history.push({...purchase, _id: 'skip', timestamp: clock.now()});
    await clock.advance(20000);
    assert.deepEqual(ctx.amounts, []);
});

test('история восстанавливает только новые покупки и не дублирует события сокета', async () => {
    const history = [];
    const {ctx, clock} = setup(history);
    const timestamp = clock.now() + 1000;
    ctx.send('ws', {...purchase, _id: 'db'});
    history.push(
        {...purchase, _id: 'old', timestamp: clock.now() - 1},
        {...purchase, _id: 'unknown'},
        {...donation, donationCurrencyType: 'coins', _id: 'spent', timestamp},
        {...purchase, _id: 'archive', fromArchive: true, timestamp},
        {...purchase, _id: 'db', timestamp},
        {...purchase, _id: 'new', timestamp: new Date(timestamp).toISOString(), packPrice: 299}
    );
    await clock.advance(20000);
    ctx.send('new', purchase);
    await clock.advance(20000);
    assert.deepEqual(ctx.amounts, [349, 299]);
});

test('после переподключения учитывает пропущенную покупку, после выхода игнорирует ответ', async () => {
    const history = [];
    const {ctx, clock, fetchLog} = setup(history);
    ctx.ws.serverMessage('41');
    await clock.advance(1500);
    history.push({...purchase, _id: 'during', timestamp: clock.now() / 1000});
    ctx.open();
    await clock.flush();
    assert.deepEqual(ctx.amounts, [349]);
    ctx.service.restart();
    history.push({...purchase, _id: 'late', timestamp: clock.now()});
    ctx.open();
    ctx.service.stop();
    await clock.advance(65000);
    assert.equal(fetchLog.length, 3);
    assert.deepEqual(ctx.amounts, [349]);
});

test('тестовый денежный донат начисляется сразу, пропущенный восстанавливается из истории один раз', async () => {
    const history = [];
    const {ctx, clock} = setup(history);
    const cash = {...donation, paymentSystem: 'TEST', paymentType: 'test', paymentSystemCurrency: 'RUB',
        timestamp: clock.now(), orderId: 'one'};
    ctx.send('live', cash);
    assert.deepEqual(ctx.amounts, [125]);
    history.push({...cash, _id: 'same-order'}, {...cash, _id: 'missed', orderId: 'two', donationAmount: 300},
        {...cash, _id: 'old', orderId: 'three', timestamp: clock.now() - 1},
        {...cash, _id: 'spent', orderId: 'four', donationCurrencyType: 'coins'});
    await clock.advance(5000);
    assert.deepEqual(ctx.amounts, [125, 300]);
    ctx.send('missed', {...cash, orderId: 'two'});
    await clock.advance(5000);
    assert.deepEqual(ctx.amounts, [125, 300]);
});

test('при отсутствии суммы доната сразу запрашивает историю', async () => {
    const history = [];
    const {ctx, clock} = setup(history);
    await clock.flush();
    history.push({...donation, _id: 'cash', timestamp: clock.now()});
    ctx.send('cash', {...donation, donationAmount: undefined});
    await clock.flush();
    assert.deepEqual(ctx.amounts, [125]);
});

test('тестовые покупки учитываются по цене пакета один раз', async () => {
    const history = [];
    const {ctx, clock} = setup(history);
    const timestamp = clock.now();
    const pack = {...purchase, paymentSystem: 'TEST', paymentType: 'test', isTest: true, isTestPayment: true};
    ctx.send('test', pack);
    assert.deepEqual(ctx.amounts, [349]);
    history.push({...pack, _id: 'test', timestamp}, {...pack, _id: 'second', timestamp, packPrice: 199});
    ctx.send('no-price', {...pack, packPrice: 0});
    await clock.advance(20000);
    assert.deepEqual(ctx.amounts, [349, 199]);
});

test('засчитывает рубли и цену пакета, исключает траты, бонусы, архив и повторы', () => {
    const {ctx} = setup();
    ctx.send('d', donation);
    ctx.send('p', {...purchase, orderId: 'order'});
    ctx.send('same-order', {...purchase, orderId: 'order'});
    ctx.send('d', donation);
    ctx.send('p', purchase);
    ctx.send('coins', {...donation, donationCurrencyType: 'coins'});
    ctx.send('sticker', {kind: 'sticker-sent', price: 500});
    ctx.send('bonus', {kind: 'welcome-bonus-earned', packPrice: 500});
    ctx.send('archive', {...donation, fromArchive: true});
    ctx.send('unknown', {...donation, donationCurrencyType: undefined});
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
