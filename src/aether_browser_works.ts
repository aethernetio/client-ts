import type { AetherCloudClient } from "./aether_client";
import type { ConnectionWork } from "./aether_client_connection_work";
import { ClientByUidReplies, PARENT_REPLY_TIMEOUT_MS } from "./aether_client_by_uid";
import { getUriFromServerDescriptor } from "./aether_client_connection_base";
import { AetherCodec } from "./aether_api";
import { UUID } from "./aether_types";

export type BrowserWorkMap = ReadonlyMap<number, string> | ReadonlyArray<readonly [number, string]>;

export function validateBrowserWorkMap(endpoints: BrowserWorkMap): Map<number, string> {
    const entries = Array.from(endpoints);
    const expected = new Map(entries);
    const addresses = [...expected.values()];
    if (entries.length !== 3 || expected.size !== 3 || ![20, 21, 24].every(id => expected.has(id)) ||
        new Set(addresses).size !== 3 || addresses.some(uri => {
            const match = /^wss:\/\/[^/:?#@\s\\]+:([1-9][0-9]{0,4})$/.exec(uri);
            return !match || Number(match[1]) > 65535;
        })) throw new Error("Expected three distinct trusted WORK endpoints");

    return expected;
}

/** The caller supplies the trusted deployment map, independently of REG's advertised descriptors. */
export async function verifyBrowserWorks(
    client: AetherCloudClient, subject: string, parent: string, endpoints: BrowserWorkMap,
    parentTimeoutMs = PARENT_REPLY_TIMEOUT_MS,
): Promise<void> {
    const expected = validateBrowserWorkMap(endpoints);
    const uid = UUID.of(subject);
    const owner = UUID.of(parent);
    if (!client.getUid()?.equals(uid) || !client.getParent().equals(owner) || uid.equals(owner))
        throw new Error("Unexpected browser identity");
    const deadline = Date.now() + 15000;
    let connections: Map<number, ConnectionWork>;
    do {
        if (client.destroyer.isDestroyed()) throw new Error("Browser connection closed");
        connections = new Map();
        for (const connection of client.getConnections()) {
            const descriptor = connection.getServerDescriptor();
            const sid = descriptor.getId();
            const uri = getUriFromServerDescriptor(descriptor, AetherCodec.WSS);
            if (!expected.has(sid) || expected.get(sid) !== uri || connections.has(sid))
                throw new Error("Unexpected WORK endpoint");
            connections.set(sid, connection);
        }
        if (connections.size === 3 && [...connections.values()].every(c => c.isWritable() && c.authorizedApi))
            break;
        if (Date.now() >= deadline) throw new Error("WORK connection unavailable");
        await new Promise(resolve => setTimeout(resolve, 100));
    } while (true);

    await Promise.all([...connections.values()].map(async connection => {
        const remote = connection.authorizedApi.openClient(uid, () => new ClientByUidReplies(),
            data => data, "byClient", uid);
        const context = remote.getFastMetaContext();
        const replies: ClientByUidReplies = context.getLocalApi();
        const reply = replies.api(remote).getParent(parentTimeoutMs);
        context.flush();
        if (!(await reply.toPromise()).equals(owner)) throw new Error("Unexpected WORK parent");
    }));
    if (client.destroyer.isDestroyed() || !client.getUid()?.equals(uid) ||
        !client.getParent().equals(owner) || client.getConnections().length !== 3 ||
        !client.getConnections().every(c => connections.get(c.getServerDescriptor().getId()) === c && c.isWritable()))
        throw new Error("Browser identity or WORK connection changed during verification");
}
