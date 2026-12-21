const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
}

function transport() {
    return { closed: false, on() {}, close() { this.closed = true; },
        async consume() { return { observer: { on() {} }, close() {}, kind: 'video' }; } };
}

function fixture(createTransport = async () => transport()) {
    const sent = [];
    const endpoints = [];
    const context = {
        console: { log() {}, error() {} },
        require(name) {
            if (name === './config') return { mediasoup: { webRtcTransport: {} } };
            if (name === 'ws') return { OPEN: 1 };
            if (name === '@epicgames-ps/mediasoup-sdp-bridge') return {
                createSdpEndpoint() {
                    const endpoint = { addConsumer() {}, createOffer() { return 'offer'; }, async processAnswer() {} };
                    endpoints.push(endpoint);
                    return endpoint;
                }
            };
            return {};
        }
    };
    vm.createContext(context);
    // Exercise the real handlers without starting a worker or opening sockets.
    const source = fs.readFileSync(path.join(__dirname, 'sfu_server.js'), 'utf8').replace(/main\(\);\s*$/, '');
    vm.runInContext(source + `\nthis.api = { onPeerConnected, onPeerDisconnected, onPeerAnswer, peers,
        initialize(source, router, socket) { streamer = source; mediasoupRouter = router; signalServer = socket; } };`, context);
    context.api.initialize({ producers: [{ id: 'video' }], dataEnabled: false },
        { createWebRtcTransport: createTransport, rtpCapabilities: {} },
        { readyState: 1, send(message) { sent.push(JSON.parse(message)); } });
    return { api: context.api, sent, endpoints };
}

test('an extra answer disconnects only the affected viewer', async () => {
    const { api, sent } = fixture();
    await api.onPeerConnected('affected');
    await api.onPeerConnected('survivor');
    await api.onPeerAnswer('affected', 'first');
    const affected = api.peers.get('affected');
    await api.onPeerAnswer('affected', 'second');
    assert.equal(affected.transport.closed, true);
    assert.equal(api.peers.has('affected'), false);
    assert.equal(api.peers.has('survivor'), true);
    assert.equal(sent.filter(m => m.type === 'disconnectPlayer').length, 1);
});

test('a disconnected pending transport cannot replace a new peer', async () => {
    const pending = deferred();
    let calls = 0;
    const { api, sent } = fixture(() => ++calls === 1 ? pending.promise : Promise.resolve(transport()));
    const obsolete = api.onPeerConnected('viewer');
    api.onPeerDisconnected('viewer');
    await api.onPeerConnected('viewer');
    const replacement = api.peers.get('viewer');
    const late = transport();
    pending.resolve(late);
    await obsolete;
    assert.equal(late.closed, true);
    assert.equal(api.peers.get('viewer'), replacement);
    assert.equal(sent.filter(m => m.type === 'offer').length, 1);
});

test('repeated connection notifications do not start parallel negotiations', async () => {
    const pending = deferred();
    let calls = 0;
    const { api, sent } = fixture(() => { calls++; return pending.promise; });
    const first = api.onPeerConnected('viewer');
    await api.onPeerConnected('viewer');
    pending.resolve(transport());
    await first;
    assert.equal(calls, 1);
    assert.equal(sent.filter(m => m.type === 'offer').length, 1);
});

test('late answer failure cannot disconnect a replacement peer', async () => {
    const { api, endpoints, sent } = fixture();
    await api.onPeerConnected('viewer');
    const pending = deferred();
    endpoints[0].processAnswer = () => pending.promise;
    const answer = api.onPeerAnswer('viewer', 'answer');
    api.onPeerDisconnected('viewer');
    await api.onPeerConnected('viewer');
    const replacement = api.peers.get('viewer');
    pending.reject(new Error('transport closed during answer'));
    await answer;
    assert.equal(api.peers.get('viewer'), replacement);
    assert.equal(sent.filter(m => m.type === 'disconnectPlayer').length, 0);
});

// Layer order: Pixel Streaming 2 offers simulcast0 (largest) first.
function orderFixture(env = {}) {
    const logs = [];
    const warnings = [];
    const context = {
        process: { env },
        console: { log: (...args) => logs.push(args), warn: (...args) => warnings.push(args), error() {} },
        require(name) {
            if (name === './config') return { mediasoup: { webRtcTransport: {} } };
            if (name === 'ws') return { OPEN: 1 };
            return {};
        }
    };
    vm.createContext(context);
    const source = fs.readFileSync(path.join(__dirname, 'sfu_server.js'), 'utf8').replace(/main\(\);\s*$/, '');
    vm.runInContext(source + `\nthis.api = { orderSimulcastEncodings, toMediasoupSpatialLayer, smallestFirstProducers,
        setStreamer(value) { streamer = value; } };`, context);
    return { api: context.api, logs, warnings };
}

async function produceOffer(fixtureApi, rids, codecs) {
    let produced;
    const transport = { async produce(options) {
        produced = options;
        return { id: 'video', observer: { once() {} } };
    } };
    fixtureApi.orderSimulcastEncodings(transport);
    await transport.produce({ kind: 'video', rtpParameters: { codecs, encodings: rids.map((rid) => ({ rid })) } });
    return Array.from(produced.rtpParameters.encodings, (encoding) => encoding.rid);
}

const h264Only = [{ mimeType: 'video/H264' }];
const h264WithRtx = [{ mimeType: 'video/H264' }, { mimeType: 'video/rtx' }];
const ps2Offer = ['simulcast0', 'simulcast1', 'simulcast2'];

test('a Pixel Streaming 2 offer without RTX is given to mediasoup smallest first', async () => {
    const { api, logs, warnings } = orderFixture();
    assert.deepEqual(await produceOffer(api, ps2Offer, h264Only), ['simulcast2', 'simulcast1', 'simulcast0']);
    assert.equal(warnings.length, 0);
    assert.match(logs[0].join(' '), /given to mediasoup smallest first/);
    assert.ok(api.smallestFirstProducers.has('video'));
});

test('a Pixel Streaming 2 offer with RTX is reordered as before', async () => {
    const { api } = orderFixture();
    assert.deepEqual(await produceOffer(api, ps2Offer, h264WithRtx), ['simulcast2', 'simulcast1', 'simulcast0']);
});

test('SFU_REORDER_WITHOUT_RTX=0 keeps the streamer order when RTX is missing', async () => {
    const { api, warnings } = orderFixture({ SFU_REORDER_WITHOUT_RTX: '0' });
    assert.deepEqual(await produceOffer(api, ps2Offer, h264Only), ps2Offer);
    assert.match(warnings[0].join(' '), /kept largest first/);
    assert.equal(api.smallestFirstProducers.has('video'), false);
});

test('an offer that is already smallest first is left alone', async () => {
    const { api } = orderFixture();
    const original = ['simulcast1', 'simulcast2'];
    assert.deepEqual(await produceOffer(api, original, h264Only), original);
});

test('the player High (index 0) maps to the largest mediasoup layer after a reorder', async () => {
    const { api } = orderFixture();
    await produceOffer(api, ps2Offer, h264Only);
    api.setStreamer({ producers: [{ id: 'video', rtpParameters: { encodings: [{}, {}, {}] } }] });
    const consumer = { type: 'simulcast', producerId: 'video' };
    assert.equal(api.toMediasoupSpatialLayer(consumer, 0), 2);
    assert.equal(api.toMediasoupSpatialLayer(consumer, 1), 1);
    assert.equal(api.toMediasoupSpatialLayer(consumer, 2), 0);
});
