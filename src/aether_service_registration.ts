import { AetherCloudClient } from "./aether_client";
import { ClientStateInMemory } from "./aether_client_state";
import { CryptoProviderFactory, SignChecker } from "./aether_crypto";
import { CryptoLib } from "./aether_api";
import { UUID } from "./aether_types";

export type ServiceProfile = {
    parent: UUID;
    endpoint: string;
    signer: SignChecker;
    masterKey: Uint8Array;
    fingerprint: string;
};

async function fingerprint(key: Uint8Array): Promise<string> {
    if (key.length !== 32) throw new Error("Invalid service key");
    const digest = await crypto.subtle.digest("SHA-256", Uint8Array.from(key));
    return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}

export async function prepareServiceProfile(parent: UUID, endpoint: string, signer: SignChecker): Promise<ServiceProfile> {
    const masterKey = Uint8Array.from(CryptoProviderFactory.getProvider("SODIUM").createSymmetricKey().getData());
    return {parent, endpoint, signer, masterKey, fingerprint: await fingerprint(masterKey)};
}

async function serviceState(profile: ServiceProfile): Promise<ClientStateInMemory> {
    const key = Uint8Array.from(profile.masterKey);
    if (!profile.parent || !profile.endpoint || profile.signer.getPublicKey().getProviderName() !== "SODIUM" ||
        await fingerprint(key) !== profile.fingerprint) throw new Error("Service profile mismatch");
    const state = new ClientStateInMemory(profile.parent, [profile.endpoint], new Set([profile.signer]), CryptoLib.SODIUM);
    state.setMasterKey(CryptoProviderFactory.getProvider("SODIUM").createSymmetricKey(key));
    return state;
}

export type ServiceCheckpoint = (uid: UUID, bytes: Uint8Array) => Promise<void>;

// Only a newly authorized enrollment may enter this path. Persist the prepared key first.
export async function registerServiceProfile(profile: ServiceProfile, persist: ServiceCheckpoint): Promise<AetherCloudClient> {
    if (typeof persist !== "function") throw new Error("A durable registration checkpoint is required");
    const state = await serviceState(profile);
    return new AetherCloudClient(state, "service", 0, persist);
}

// The UID is the subject of the verified enrollment status, never a guessed identifier.
export async function resumeServiceProfile(profile: ServiceProfile, uid: UUID): Promise<AetherCloudClient> {
    if (!(uid instanceof UUID) || !uid.data.some(byte => byte !== 0) || uid.equals(profile.parent)) {
        throw new Error("A verified service UID is required");
    }
    const state = await serviceState(profile);
    state.setUid(uid);
    return new AetherCloudClient(state, "service");
}

export async function reopenServiceProfile(profile: ServiceProfile, uid: UUID, bytes: Uint8Array): Promise<AetherCloudClient> {
    const expected = await serviceState(profile);
    const state = new ClientStateInMemory(bytes);
    const signers = [...state.getRootSigners()];
    const signer = profile.signer.getPublicKey().getData();
    if (!state.getUid()?.equals(uid) || !state.getParentUid().equals(expected.getParentUid()) ||
        state.getRegistrationUri().length !== 1 || state.getRegistrationUri()[0] !== profile.endpoint ||
        signers.length !== 1 || !signers[0].getPublicKey().getData().every((value, i) => value === signer[i]) ||
        await fingerprint(state.getMasterKey()!.getData()) !== profile.fingerprint) {
        throw new Error("Stored service profile mismatch");
    }
    return new AetherCloudClient(state, "service");
}

export async function verifyServiceProfile(client: AetherCloudClient, uid: UUID, parent: UUID): Promise<Uint8Array> {
    await client.connect().toPromise(25000);
    if (!client.getUid()?.equals(uid) || !client.getParent().equals(parent)) throw new Error("Unexpected service identity");
    const api = await client.getClientApi(uid).toPromise(8000);
    if (!(await api.getParent().toPromise(8000)).equals(parent)) throw new Error("Unexpected service parent");
    await client.forceUpdateStateFromCache().toPromise(8000);
    return client.state.save();
}
