// Copyright Epic Games, Inc. All Rights Reserved.
import type WebSocket from 'ws';
import { Messages } from '@epicgames-ps/lib-pixelstreamingcommon-ue5.8';
import { SFUConnection } from './SFUConnection';
import { StreamerConnection } from './StreamerConnection';
import { StreamerRegistry } from './StreamerRegistry';
import { PlayerRegistry } from './PlayerRegistry';
import { SignallingServer } from './SignallingServer';

// A streamer the SFU can subscribe to, with no socket behind it.
function unconnectedStreamer(streamerId: string): StreamerConnection {
    const streamer = new StreamerConnection({} as unknown as SignallingServer, {} as unknown as WebSocket);
    streamer.streamerId = streamerId;
    return streamer;
}

describe('SFUConnection subscribe', () => {
    it('leaves the previous streamer when it subscribes to another', () => {
        const a = unconnectedStreamer('A');
        const b = unconnectedStreamer('B');
        const streamerRegistry = new StreamerRegistry();
        streamerRegistry.streamers.push(a, b);
        const server = {
            streamerRegistry,
            playerRegistry: new PlayerRegistry()
        } as unknown as SignallingServer;
        const sfu = new SFUConnection(server, {} as unknown as WebSocket);
        sfu.playerId = 'SFU1';

        sfu.protocol.emit(Messages.subscribe.typeName, {
            type: Messages.subscribe.typeName,
            streamerId: 'A'
        });
        sfu.protocol.emit(Messages.subscribe.typeName, {
            type: Messages.subscribe.typeName,
            streamerId: 'B'
        });

        expect(a.subscribers.has('SFU1')).toBe(false);
        expect(b.subscribers.has('SFU1')).toBe(true);
        // A disconnect from the old streamer must not detach the SFU from the one it is on now.
        a.emit('disconnect');
        expect(sfu.subscribedStreamer).toBe(b);
    });
});


function fixture(subscribed: boolean) {
    const disconnect = jest.fn();
    const connection = Object.assign(Object.create(SFUConnection.prototype), {
        streamerId: 'SFU', subscribers: new Set(['viewer'])
    }) as SFUConnection;
    const player = { subscribedStreamer: subscribed ? connection : {}, protocol: { disconnect } };
    Object.assign(connection, { server: { playerRegistry: { get: () => player } } });
    const request = (connection as unknown as { onDisconnectPlayerRequest(message: Messages.disconnectPlayer): void })
        .onDisconnectPlayerRequest.bind(connection);
    return { connection, request, disconnect };
}

test('SFU failure explicitly disconnects its affected subscriber', () => {
    const { request, disconnect } = fixture(true);
    request({ type: 'disconnectPlayer', playerId: 'viewer', reason: 'SFU negotiation failed' });
    expect(disconnect).toHaveBeenCalledWith(1011, 'SFU negotiation failed');
});

test('SFU cannot disconnect a player that has switched to another streamer', () => {
    const { request, disconnect } = fixture(false);
    request({ type: 'disconnectPlayer', playerId: 'viewer', reason: 'stale failure' });
    expect(disconnect).not.toHaveBeenCalled();
});

test('SFU cannot disconnect an unrelated player', () => {
    const { connection, request, disconnect } = fixture(true);
    connection.subscribers.clear();
    request({ type: 'disconnectPlayer', playerId: 'viewer', reason: 'unrelated' });
    expect(disconnect).not.toHaveBeenCalled();
});
