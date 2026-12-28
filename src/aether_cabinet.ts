import { AetherCloudClient } from "./aether_client";
import { ClientStateInMemory } from "./aether_client_state";
import { SignChecker } from "./aether_crypto";
import { applySodium } from "./aether_crypto_sodium";
import { UUID } from "./aether_types";
import {
    prepareServiceProfile, registerServiceProfile, reopenServiceProfile,
    resumeServiceProfile, ServiceProfile,
} from "./aether_service_registration";
import { BrowserWorkMap, validateBrowserWorkMap, verifyBrowserWorks } from "./aether_browser_works";

export interface BrowserEnrollment {
    operation: string;
    root: string;
    fingerprint: string;
    expires_at: number;
    approved: boolean;
    status: "PENDING" | "ACTIVE" | "CONFIRMED" | "CONSUMED" | "EXPIRED" | "INACTIVE";
    uid: string | null;
}

export interface CabinetSession {
    account: string;
    device: string;
    root: string;
    role: "admin" | "reader" | "superadmin";
    admin: string | null;
}

export interface CabinetAccounts {
    session(): Promise<CabinetSession>;
    enroll?(root: string, fingerprint: string): Promise<BrowserEnrollment>;
    status?(operation: string | null, root: string, fingerprint: string): Promise<BrowserEnrollment>;
    confirm?(operation: string, root: string, uid: string): Promise<{accepted: boolean}>;
    challenge(root: string, uid: string, operation: string): Promise<{ verifier: string; nonce: string }>;
    bind(root: string, uid: string, nonce: string, operation: string): Promise<void>;
}

const utf8 = new TextEncoder();
const uidText = (uid: UUID) => uid.toAString().toString().toLowerCase();
const sameProfile = (a: CabinetSession, b: CabinetSession) =>
    a.account === b.account && a.root === b.root && a.device === b.device && a.role === b.role;

interface StoredState {
    uid: string;
    closed?: boolean;
    key: CryptoKey;
    iv: Uint8Array<ArrayBuffer>;
    ciphertext: ArrayBuffer;
    enrollment?: {
        operation: string | null;
        requested: boolean;
        fingerprint: string;
        started: boolean;
        confirmed: boolean;
    };
}

async function storeProfile(id: string, record?: StoredState): Promise<StoredState | undefined> {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open("aether-cabinet", 1);
        request.onupgradeneeded = () => request.result.createObjectStore("profiles");
        request.onerror = () => reject(request.error);
        request.onsuccess = () => resolve(request.result);
    });
    try {
        return await new Promise((resolve, reject) => {
            const tx = db.transaction("profiles", record ? "readwrite" : "readonly");
            const store = tx.objectStore("profiles");
            const request = record ? store.put(record, id) : store.get(id);
            tx.oncomplete = () => resolve(record ?? request.result);
            tx.onabort = () => reject(tx.error);
        });
    } finally {
        db.close();
    }
}

async function seal(id: string, key: CryptoKey, bytes: Uint8Array, uid: string,
                    enrollment?: StoredState["enrollment"]): Promise<StoredState> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt(
        {name: "AES-GCM", iv, additionalData: utf8.encode(id)}, key, Uint8Array.from(bytes),
    );
    const record: StoredState = {key, iv, ciphertext, uid, enrollment};
    await storeProfile(id, record);
    return record;
}

async function unseal(id: string, record: StoredState): Promise<Uint8Array> {
    return new Uint8Array(await crypto.subtle.decrypt(
        {name: "AES-GCM", iv: record.iv, additionalData: utf8.encode(id)}, record.key, record.ciphertext,
    ));
}

async function openEnrollment(
    accounts: CabinetAccounts, profile: CabinetSession, id: string, endpoint: string,
    signer: SignChecker, stored?: StoredState,
): Promise<{client: AetherCloudClient; record: StoredState}> {
    if (!accounts.enroll || !accounts.status || !accounts.confirm) throw new Error("Browser enrollment required");
    const parent = UUID.fromString(profile.root);
    let record = stored;
    if (!record) {
        const prepared = await prepareServiceProfile(parent, endpoint, signer);
        try {
            const key = await crypto.subtle.generateKey({name: "AES-GCM", length: 256}, false, ["encrypt", "decrypt"]);
            record = await seal(id, key, prepared.masterKey, "", {
                operation: null, requested: false, fingerprint: prepared.fingerprint, started: false, confirmed: false,
            });
        } finally { prepared.masterKey.fill(0); }
    }
    const enrollment = record.enrollment!;
    const firstRequest = !enrollment.requested;
    if (firstRequest) {
        enrollment.requested = true;
        await storeProfile(id, record);
    }
    const grant = firstRequest
        ? await accounts.enroll(profile.root, enrollment.fingerprint)
        : await accounts.status(enrollment.operation, profile.root, enrollment.fingerprint);
    const pending = grant.status === "PENDING" && grant.uid === null;
    const active = (grant.status === "ACTIVE" || grant.status === "CONFIRMED") &&
        grant.approved === false && !!grant.uid;
    if (grant.root !== profile.root || grant.fingerprint !== enrollment.fingerprint ||
        !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(grant.operation) ||
        (enrollment.operation && grant.operation !== enrollment.operation) ||
        !Number.isSafeInteger(grant.expires_at) || (pending && grant.expires_at <= Date.now() / 1000) ||
        (!pending && !active) || (grant.uid && grant.uid === profile.root) ||
        typeof grant.approved !== "boolean" || (grant.uid !== null && typeof grant.uid !== "string") ||
        (record.uid && grant.uid !== record.uid) || (profile.admin && grant.uid !== profile.admin)) {
        throw new Error("Browser enrollment mismatch or expired");
    }
    if (!enrollment.operation) {
        enrollment.operation = grant.operation;
        await storeProfile(id, record);
    }
    if (grant.status === "CONFIRMED") enrollment.confirmed = true;
    const bytes = await unseal(id, record);
    try {
        if (record.uid) {
            const state = new ClientStateInMemory(bytes);
            const prepared: ServiceProfile = {parent, endpoint, signer,
                masterKey: state.getMasterKey()!.getData(), fingerprint: enrollment.fingerprint};
            const client = await reopenServiceProfile(prepared, UUID.fromString(record.uid), bytes);
            return {client, record};
        }
        const prepared: ServiceProfile = {parent, endpoint, signer, masterKey: bytes, fingerprint: enrollment.fingerprint};
        if (grant.uid) {
            if (!enrollment.started) throw new Error("Unexpected UID for unstarted enrollment");
            const client = await resumeServiceProfile(prepared, UUID.fromString(grant.uid));
            return {client, record};
        }
        if (enrollment.started) throw new Error("Registration already attempted. Await verified UID");
        if (!grant.approved) throw new Error("Browser enrollment awaiting approval");
        const fresh = await accounts.session();
        if (!sameProfile(profile, fresh) || fresh.admin !== null) throw new Error("Session changed");
        enrollment.started = true;
        await storeProfile(id, record);
        const client = await registerServiceProfile(prepared, async (uid, profileBytes) => {
            try {
                const checkpoint = await seal(id, record!.key, profileBytes, uidText(uid), enrollment);
                Object.assign(record!, checkpoint);
            } finally { profileBytes.fill(0); }
        });
        return {client, record};
    } finally { bytes.fill(0); }
}

export class CabinetIdentity {
    private constructor(
        private readonly accounts: CabinetAccounts,
        private readonly profile: CabinetSession,
        private readonly client: AetherCloudClient,
        readonly uid: string,
    ) {}

    static async open(accounts: CabinetAccounts, endpoint: string, trust: SignChecker,
                      workEndpoints: BrowserWorkMap): Promise<CabinetIdentity> {
        const profile = await accounts.session();
        if (profile.role !== "admin" || !profile.account || !profile.device || !profile.root) {
            throw new Error("An authorized organization administrator is required");
        }
        if (new URL(endpoint).protocol !== "wss:") throw new Error("WSS required");
        const root = UUID.fromString(profile.root);
        const id = JSON.stringify([profile.account, profile.device, profile.root, endpoint]);
        return navigator.locks.request("aether-cabinet:" + id, async () => {
            await applySodium();
            let record = await storeProfile(id);
            if (profile.admin && !record) throw new Error("Missing bound device profile");
            if (record && !record.enrollment && record.uid !== profile.admin) throw new Error("Profile is revoked or mismatched");
            if (!workEndpoints) throw new Error("Trusted WORK map required");
            if (record && !record.enrollment && !record.closed) throw new Error("Invalid device profile");
            const works = validateBrowserWorkMap(workEndpoints);
            let state: ClientStateInMemory;
            let client: AetherCloudClient;
            let operation: string | undefined;
            if (record && !record.enrollment) {
                const aad = JSON.stringify([id, record.uid]);
                const bytes = new Uint8Array(await crypto.subtle.decrypt(
                    {name: "AES-GCM", iv: record.iv, additionalData: utf8.encode(aad)}, record.key, record.ciphertext,
                ));
                try {
                    operation = new TextDecoder("utf-8", {fatal: true}).decode(bytes.subarray(0, 36));
                    UUID.fromString(operation);
                    state = new ClientStateInMemory(bytes.subarray(36));
                } finally {
                    bytes.fill(0);
                }
                if (!state.getUid() || uidText(state.getUid()!) !== record.uid ||
                    !root.equals(state.getParentUid()) || state.getRegistrationUri().length !== 1 ||
                    state.getRegistrationUri()[0] !== endpoint) throw new Error("Invalid device state");
                client = new AetherCloudClient(state, "cabinet");
            } else {
                const opening = await openEnrollment(accounts, profile, id, endpoint, trust, record);
                record = opening.record;
                client = opening.client;
                state = client.state as ClientStateInMemory;
            }
            try {
                await client.connect().toPromise(25000);
                const uid = uidText(client.getUid()!);
                if (profile.admin && uid !== profile.admin) throw new Error("UID changed");
                if (uid === profile.root) throw new Error("Organization root cannot be used as a device");
                await verifyBrowserWorks(client, uid, profile.root, works);
                const fresh = await accounts.session();
                if (!sameProfile(profile, fresh) || fresh.admin !== profile.admin) throw new Error("Session changed");
                if (record.enrollment && !record.enrollment.confirmed) {
                    const enrollment = record.enrollment;
                    await client.forceUpdateStateFromCache().toPromise(8000);
                    const verified = state.save();
                    try {
                        record = await seal(id, record.key, verified, uid, enrollment);
                    } finally { verified.fill(0); }
                    const confirmation = await accounts.confirm!(enrollment.operation!, profile.root, uid);
                    if (confirmation.accepted !== true) throw new Error("Browser confirmation rejected");
                    enrollment.confirmed = true;
                    await storeProfile(id, record);
                }
                operation = record.enrollment?.operation ?? operation;
                if (!operation) throw new Error("Missing browser operation");
                const proof = await accounts.challenge(profile.root, uid, operation);
                await client.sendMessage(UUID.fromString(proof.verifier), utf8.encode(proof.nonce)).toPromise(8000);
                await accounts.bind(profile.root, uid, proof.nonce, operation);
                const bound = await accounts.session();
                if (!sameProfile(profile, bound) || bound.admin !== uid) throw new Error("Binding rejected");
                if (record.enrollment) {
                    await client.forceUpdateStateFromCache().toPromise(8000);
                    const key = await crypto.subtle.generateKey({name: "AES-GCM", length: 256}, false, ["encrypt", "decrypt"]);
                    const iv = crypto.getRandomValues(new Uint8Array(12));
                    const bytes = new Uint8Array(state.save());
                    const payload = new Uint8Array(36 + bytes.length);
                    try {
                        if (!operation || utf8.encode(operation).length !== 36) throw Error("Missing browser operation");
                        payload.set(utf8.encode(operation));
                        payload.set(bytes, 36);
                        const ciphertext = await crypto.subtle.encrypt(
                            {name: "AES-GCM", iv, additionalData: utf8.encode(JSON.stringify([id, uid]))}, key, payload,
                        );
                        await storeProfile(id, {key, iv, ciphertext, uid, closed: true});
                    } finally {
                        payload.fill(0);
                        bytes.fill(0);
                    }
                }
                return new CabinetIdentity(accounts, bound, client, uid);
            } catch (error) {
                client.destroy(true);
                throw error;
            }
        });
    }

    getClient(): AetherCloudClient {
        if (this.client.destroyer.isDestroyed()) throw new Error("Cabinet identity is closed");
        return this.client;
    }

    async parent(): Promise<string> {
        const current = await this.accounts.session();
        if (!sameProfile(this.profile, current) || current.admin !== this.uid) throw new Error("Permission revoked");
        const api = await this.client.getClientApi(UUID.fromString(this.uid)).toPromise(8000);
        const parent = uidText(await api.getParent().toPromise(8000));
        if (parent !== current.root) throw new Error("Parent verification failed");
        return parent;
    }

    async close(): Promise<void> {
        await this.client.destroy(true).toPromise(3000);
    }
}
