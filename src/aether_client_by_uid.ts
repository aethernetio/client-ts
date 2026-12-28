import { ServerApiByUid, ServerApiByUidRemote } from "./aether_api";
import { AFuture, ARFuture } from "./aether_future";
import { UUID } from "./aether_types";

export const PARENT_REPLY_TIMEOUT_MS = 35_000;

export type ClientByUidApi = Omit<ServerApiByUid, "getBalance" | "getParent" | "getBeneficiary" | "setBeneficiary"> & {
    getBalance(): ARFuture<bigint>;
    getParent(timeoutMs?: number): ARFuture<UUID>;
    getBeneficiary(): ARFuture<UUID>;
    setBeneficiary(uid: UUID): AFuture;
};

/** Replies on this stream do not carry request IDs. Keep timed-out slots until their replies arrive. */
class Reply<T> {
    private pending: ARFuture<T> | undefined;

    request(send: () => void, timeoutMs = 8000): ARFuture<T> {
        const result = ARFuture.make<T>();
        if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 0x7fffffff) {
            result.tryError(new RangeError("Invalid client API timeout"));
            return result;
        }
        if (this.pending) {
            result.tryError(new Error("A request for this reply is already outstanding"));
            return result;
        }
        this.pending = result;
        result.timeoutError(timeoutMs / 1000, "Timed out waiting for client API reply");
        try {
            send();
        } catch (error) {
            this.pending = undefined;
            result.tryError(error as Error);
        }
        return result;
    }

    receive(value: T): void {
        const pending = this.pending;
        this.pending = undefined;
        pending?.tryDone(value);
    }
}

export class ClientByUidReplies {
    private readonly balance = new Reply<bigint>();
    private readonly parent = new Reply<UUID>();
    private readonly beneficiary = new Reply<UUID>();
    private readonly setBeneficiaryAck = new Reply<void>();

    api(remote: ServerApiByUidRemote): ClientByUidApi {
        return Object.assign(Object.create(remote), {
            getBalance: () => this.balance.request(() => remote.getBalance()),
            getParent: (timeoutMs = PARENT_REPLY_TIMEOUT_MS) =>
                this.parent.request(() => remote.getParent(), timeoutMs),
            getBeneficiary: () => this.beneficiary.request(() => remote.getBeneficiary()),
            setBeneficiary: (uid: UUID) => this.setBeneficiaryAck.request(() => remote.setBeneficiary(uid)),
        });
    }

    sendBalance(balance: bigint): void { this.balance.receive(balance); }
    sendParent(uid: UUID): void { this.parent.receive(uid); }
    sendBeneficiary(uid: UUID): void { this.beneficiary.receive(uid); }
    sendSetBeneficiaryAck(): void { this.setBeneficiaryAck.receive(undefined); }
}
