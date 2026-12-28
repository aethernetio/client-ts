import { AuthorizedApiRemote, InboxRule } from "../src/aether_api";
import { AetherCloudClient } from "../src/aether_client";
import { ConnectionWork, MyClientApiSafe } from "../src/aether_client_connection_work";
import { AFuture, ARFuture } from "../src/aether_future";
import { UUID } from "../src/aether_types";

test("Inbox correlates concurrent replies and rejects errors and mismatched receivers", async () => {
    const connect = jest.spyOn(AetherCloudClient.prototype, "connect").mockReturnValue(AFuture.make());
    const client = new AetherCloudClient();
    connect.mockRestore();
    const callback = new MyClientApiSafe(client, {} as ConnectionWork);
    const inbox = jest.fn();
    jest.spyOn(client, "getAuthApiFuture").mockReturnValue(
        ARFuture.of({ inbox } as unknown as AuthorizedApiRemote),
    );
    const flush = jest.spyOn(client, "flush").mockImplementation(() => {});
    const receiver = UUID.randomUUID();
    const parent = UUID.randomUUID();
    const source = UUID.randomUUID();
    const rules = [new InboxRule("uid", source, true)];
    try {
        const list = client.inbox(receiver, "list");
        const allow = client.inbox(receiver, "allow", "uid", source, 1);
        await Promise.resolve();
        const [listId] = inbox.mock.calls[0];
        const [allowId] = inbox.mock.calls[1];
        expect(allowId.equals(listId)).toBe(false);
        expect(inbox).toHaveBeenLastCalledWith(allowId, receiver, "allow", "uid", source, 1);
        expect(flush).toHaveBeenCalledTimes(2);
        callback.sendInbox(allowId, receiver, "", parent, 1, rules);
        callback.sendInbox(allowId, receiver, "duplicate", parent, 0, []);
        callback.sendInbox(listId, receiver, "denied", parent, 0, []);
        await expect(allow).resolves.toEqual({ receiver, parent, depth: 1, rules });
        await expect(list).rejects.toThrow("denied");

        const wrong = client.inbox(receiver, "list");
        await Promise.resolve();
        callback.sendInbox(inbox.mock.calls[2][0], source, "", parent, 0, []);
        await expect(wrong).rejects.toThrow("Unexpected receiver");
    } finally {
        client.destroy(true);
    }
});
