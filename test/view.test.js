const {test} = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');

test('масштабирование цены ограничено размером, который можно сохранить', async () => {
    const node = {style: {}, classList: {toggle() {}}, addEventListener(name, fn) { this[name] = fn; }};
    const document = {documentElement: node, getElementById: () => node, addEventListener() {}};
    let label;
    const timerBridge = {
        onState() {}, onEvent() {}, getState: async () => ({rubLabel: {fontSize: 20}}),
        setPriceLabel: v => { label = v; }
    };
    vm.runInNewContext(fs.readFileSync(require.resolve('../view/view.js'), 'utf8'), {window: {timerBridge}, document});
    await Promise.resolve();
    node.wheel({deltaY: -1, preventDefault() {}});
    assert.equal(label.fontSize, 20);
    assert.equal(node.style.fontSize, '20rem');
});
