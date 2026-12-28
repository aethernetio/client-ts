import {
    AetherCodec, CoderAndPort, IPAddressAndPorts, IPAddressAndPortsList, IPAddressV4,
    ServerApiByUidRemote, ServerDescriptor,
} from "../src/aether_api";
import { verifyBrowserWorks } from "../src/aether_browser_works";
import { AetherCloudClient } from "../src/aether_client";
import { ClientByUidReplies } from "../src/aether_client_by_uid";
import { UUID } from "../src/aether_types";

const subject = UUID.randomUUID();
const parent = UUID.randomUUID();
const endpoints = new Map([20, 21, 24].map(id => [id, "wss://127.0.0.1:" + (29000 + id)]));

function checkWorks(delayMs: number, timeoutMs?: number) {
    const connections = [...endpoints.keys()].map(id => {
        const address = new IPAddressAndPorts(new IPAddressV4(Uint8Array.of(127, 0, 0, 1)),
            [new CoderAndPort(AetherCodec.WSS, 29000 + id)]);
        const descriptor = new ServerDescriptor(id, new IPAddressAndPortsList([address]), []);
        const replies = new ClientByUidReplies();
        const remote = {
            getParent: () => setTimeout(() => replies.sendParent(parent), id === 24 ? delayMs : 1),
            getFastMetaContext: () => ({ getLocalApi: () => replies, flush: () => {} }),
        };
        return {
            getServerDescriptor: () => descriptor,
            isWritable: () => true,
            authorizedApi: { openClient: () => remote },
        };
    });
    const client = {
        getConnections: () => connections,
        getUid: () => subject,
        getParent: () => parent,
        destroyer: { isDestroyed: () => false },
    } as unknown as AetherCloudClient;
    return verifyBrowserWorks(client, subject.toAString().toString(), parent.toAString().toString(),
        endpoints, timeoutMs);
}

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

test("WORK 24 can answer after eight seconds with an explicit parent timeout", async () => {
    const result = checkWorks(12000, 20000);
    jest.advanceTimersByTime(12000);
    await expect(result).resolves.toBeUndefined();
});

test.each([[undefined, 8000], [20000, 20000]])("rejects a late WORK 24 reply", async (limit, deadline) => {
    const result = checkWorks(deadline + 1, limit);
    jest.advanceTimersByTime(deadline);
    await expect(result).rejects.toThrow("Timed out waiting for client API reply");
});

test("a parent timeout cannot extend balance requests or reopen an unanswered slot", async () => {
    const replies = new ClientByUidReplies();
    const remote = { getParent: jest.fn(), getBalance: jest.fn() } as unknown as ServerApiByUidRemote;
    const api = replies.api(remote);
    const pending = api.getParent(20000).toPromise();
    const balance = api.getBalance().toPromise();
    jest.advanceTimersByTime(8000);
    await expect(balance).rejects.toThrow("Timed out waiting for client API reply");
    jest.advanceTimersByTime(12000);
    await expect(pending).rejects.toThrow("Timed out waiting for client API reply");
    await expect(api.getParent().toPromise()).rejects.toThrow("already outstanding");
    expect(remote.getParent).toHaveBeenCalledTimes(1);
});
