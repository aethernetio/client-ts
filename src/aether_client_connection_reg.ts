import { ConnectionBase } from "./aether_client_connection_base";
import { AetherCloudClient } from "./aether_client";
import { WorkProofUtil } from "./aether_work_proof";
import { CryptoUtils } from "./aether_crypto_utils";
import { AKey, CryptoEngine, CryptoProviderFactory } from "./aether_crypto";
import { URI, UUID } from "./aether_types";
import { AFuture, ARFuture } from "./aether_future";
import {
    ClientApiRegSafe, ClientApiRegSafeStream, ClientApiUnsafe, Cloud, IpInfo,
    Key, LoginClientStream, PowMethod, RecoveryResult, RegistrationDirectResult,
    RegistrationRootApi, RegistrationRootApiRemote, ServerDescriptor,
    ServerRegistrationApiRemote, SignedKey, WorkProofDTO,
} from "./aether_api";

export class ConnectionRegistration
    extends ConnectionBase<ClientApiUnsafe, RegistrationRootApiRemote>
    implements ClientApiUnsafe {
    private readonly returnKey: Key;
    private readonly returnEngine: CryptoEngine;
    private readonly publicKey = ARFuture.make<SignedKey>();
    private readonly workProof = ARFuture.make<WorkProofDTO>();
    private readonly registered = ARFuture.make<RegistrationDirectResult>();
    private readonly recovered = ARFuture.make<RecoveryResult>();
    private readonly myIp = ARFuture.make<IpInfo>();
    private readonly descriptors = ARFuture.make<ServerDescriptor[]>();
    readonly connectFuture = AFuture.make();
    private safeApi: ServerRegistrationApiRemote | null = null;
    private started = false;

    constructor(client: AetherCloudClient, uri: URI) {
        super(client, uri, ClientApiUnsafe.META, RegistrationRootApi.META);
        const provider = CryptoProviderFactory.getProvider(client.getCryptoLib().toString());
        const key: AKey.Symmetric = provider.createSymmetricKey();
        this.returnKey = CryptoUtils.aKeyToDtoKey(key);
        this.returnEngine = key.toCryptoEngine();
    }

    private openSafeApi(): ARFuture<ServerRegistrationApiRemote> {
        const root = this.getRootApi()!;
        root.getAsymmetricPublicKey(this.client.getCryptoLib());
        return this.publicKey.map(signedKey => {
            const key = CryptoUtils.dtoSignedKeyToInternal(signedKey);
            if (!this.client.verifySign(key)) throw new Error("Registration server signature verification failed");
            const engine = key.key.asAsymmetric().toCryptoEngine();
            const api = root.openEnter(
                this.client.getCryptoLib(), () => ClientApiRegSafe.EMPTY,
                bytes => engine.encrypt(bytes), "reg safe",
            );
            this.safeApi = api;
            api.setReturnKey(this.returnKey);
            return api;
        });
    }

    public registration(): AFuture {
        if (this.client.getUid()) return AFuture.ofThrow(new Error("Existing UID requires recovery"));
        if (this.started) return this.connectFuture;
        this.started = true;
        const fail = (error: Error) => this.connectFuture.tryError(error);
        this.openSafeApi().to((api: ServerRegistrationApiRemote) => {
            this.workProof.to((proof: WorkProofDTO) => {
                const passwords = WorkProofUtil.generateProofOfWorkPool(
                    proof.getSalt(), proof.getSuffix(), proof.getMaxHashVal(), proof.getPoolSize(), 5300,
                );
                this.registered.to((result: RegistrationDirectResult) => {
                    this.client.checkpointRegistration(result).then(() => {
                        if (this.client.destroyer.isDestroyed()) return;
                        this.resolveServers(api, result.getCloud()).toRunnable(() => {
                            this.client.confirmRegistration(result);
                            this.connectFuture.tryDone();
                        }).onError(fail);
                    }).catch(fail);
                }).onError(fail);
                if (this.client.getUid() || this.client.destroyer.isDestroyed()) return;
                api.registrationDirect(
                    proof.getSalt(), proof.getSuffix(), passwords, this.client.getParent(),
                    CryptoUtils.aKeyToDtoKey(this.client.getMasterKey()),
                );
            }).onError(fail);
            api.requestWorkProofData(this.client.getParent(), PowMethod.AE_BCRYPT_CRC32);
        }).onError(fail);
        return this.connectFuture;
    }

    public recoverIdentity(uid: UUID): AFuture {
        const result = AFuture.make();
        const master = this.client.state.getMasterKey();
        if (!master || !this.client.getUid()?.equals(uid)) {
            return result.error(new Error("Recovery requires the original UID and key"));
        }
        const key = CryptoUtils.aKeyToDtoKey(master);
        this.openSafeApi().to((api: ServerRegistrationApiRemote) => {
            this.recovered.to((response: RecoveryResult) => {
                const cloud = response.getCloud();
                const servers = response.getServers();
                if (!response.getAlias() || !cloud?.data.length ||
                    !cloud.data.every(sid => servers.some(server => server.getId() === sid))) {
                    result.tryError(new Error("Incomplete recovery response"));
                    return;
                }
                if (this.client.destroyer.isDestroyed() || !this.client.getUid()?.equals(uid)) {
                    result.tryError(new Error("Recovery no longer active"));
                    return;
                }
                for (const server of servers) this.client.putServerDescriptor(server);
                this.client.state.setAlias(response.getAlias());
                this.client.setCloud(uid, cloud);
                result.tryDone();
            }).onError(error => result.tryError(error));
            // The REG recovery API recognizes the existing key and returns its current profile.
            api.recovery(uid, key, key);
        }).onError(error => result.tryError(error));
        return result;
    }

    public resolveCloudPublic(cloud: Cloud): AFuture {
        const result = AFuture.make();
        this.openSafeApi().to((api: ServerRegistrationApiRemote) => this.resolveServers(api, cloud).pipeTo(result))
            .onError(error => result.tryError(error));
        return result;
    }

    private resolveServers(api: ServerRegistrationApiRemote, cloud: Cloud): AFuture {
        const result = AFuture.make();
        this.descriptors.to((descriptors: ServerDescriptor[]) => {
            for (const descriptor of descriptors) this.client.putServerDescriptor(descriptor);
            result.tryDone();
        }).onError(error => result.tryError(error));
        api.resolveServers(cloud);
        return result;
    }

    public enterRegistration(stream: ClientApiRegSafeStream): void {
        if (!this.safeApi) throw new Error("Registration response arrived before opening the safe API");
        stream.asIn().ctx(this.safeApi.getFastMetaContext())
            .convert((bytes: Uint8Array) => this.returnEngine.decrypt(bytes)).accept();
    }

    public sendAsymmetricPublicKey(key: SignedKey): void { this.publicKey.tryDone(key); }
    public sendWorkProofData(parent: UUID, proof: WorkProofDTO): void {
        if (parent.equals(this.client.getParent())) this.workProof.tryDone(proof);
    }
    public sendRegistrationDirect(result: RegistrationDirectResult): void { this.registered.tryDone(result); }
    public sendResolvedServers(servers: ServerDescriptor[]): void { this.descriptors.tryDone(servers); }
    public sendCurrentTimeUtc(_time: bigint): void {}
    public getMyIp(): ARFuture<IpInfo> {
        this.getRootApi()!.getMyIp();
        return this.myIp;
    }
    public sendMyIpInfo(info: IpInfo): void { this.myIp.tryDone(info); }
    public sendRecoveredClientState(result: RecoveryResult): void { this.recovered.tryDone(result); }
    public sendSafeApiData(_data: LoginClientStream): void {}
    public sendSafeApiDataMulti(_backId: number, _data: LoginClientStream): void {}
}
