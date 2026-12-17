// Browser-independent USB test for delayed ESP32 boot response.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function fakeElement() {
  const handlers = {};
  return {
    handlers, disabled: false, textContent: '', style: {},
    className: '',
    classList: { add() {}, remove() {}, contains() { return false; } },
    parentElement: { appendChild() {} },
    addEventListener(type, cb) { handlers[type] = cb; },
    append() {}, appendChild() {}, replaceChildren() {},
    setAttribute() {}, focus() { this.focused = true; },
    click() { if (handlers.click) return handlers.click(); }
  };
}

test('USB discovery retries identification after delayed ESP32 startup', async () => {
  const nodes = Object.fromEntries([
    'btn-usb-identify','usb-tracker-status','btn-ttn-unregistered',
    'ttn-unregistered-list','trk-create-deveui','btn-new-tracker'
  ].map(id => [id, fakeElement()]));
  let attempts = 0, closed = false, controller;
  const port = {
    readable: null, writable: null,
    async open(options) {
      assert.equal(options.baudRate, 115200);
      this.readable = new ReadableStream({
        start(c) { controller = c; }
      });
      this.writable = new WritableStream({
        async write(value) {
          const message = new TextDecoder().decode(value);
          assert.equal(message, 'RM_IDENTIFY\n');
          attempts++;
          // Simuleer ESP32 die de eerste drie verzoeken mist tijdens reset.
          if (attempts === 4) {
            controller.enqueue(new TextEncoder().encode('RM_HELTEC_READY fw=v2\r\n'));
          }
        }
      });
    },
    async close() { closed = true; }
  };
  const created = [];
  const doc = {
    getElementById(id) { return nodes[id] || null; },
    createElement() { const node=fakeElement(); created.push(node); return node; }
  };
  const ctx = {
    document: doc,
    navigator: { serial: {
      requestPort: async () => port,
      getPorts: async () => [],
      addEventListener() {}
    }},
    window: { isSecureContext: true },
    console,
    TextEncoder, TextDecoder, WeakSet,
    setTimeout(cb, ms) { return setTimeout(cb, Math.max(1, Math.floor(ms / 100))); },
    clearTimeout
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'tracker-usb.js'), 'utf8'), ctx);
  ctx.window.rmTrackerDiscoveryStart();
  await nodes['btn-usb-identify'].click();
  assert.ok(attempts >= 4, 'Must retry serial handshake until firmware answers');
  assert.match(nodes['usb-tracker-status'].textContent, /herkend/i);
  assert.equal(nodes['trk-create-deveui'].focused, true);
  const shortcut=created.find(n=>n.textContent==='Tracker toevoegen');
  let opened=false;
  nodes['btn-new-tracker'].addEventListener('click',()=>{opened=true;});
  shortcut.click();
  assert.equal(opened,true,'USB notification opens registration');
  assert.equal(closed, true);
  assert.equal(nodes['btn-usb-identify'].disabled, false);
});
