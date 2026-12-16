// Edgegap API calls the plugin makes, mirroring the Unity and Godot plugins:
// https://github.com/edgegap/buildtool-unity-plugin, https://github.com/edgegap/buildtool-godot-plugin
// Uses the editor's built-in fetch (Cocos Creator 3.8 runs Electron 31 / Node 20), so no dependencies.

export const API_BASE = 'https://api.edgegap.com';

export interface RegistryInfo {
    registryUrl: string; // registry.edgegap.com
    project: string;     // namespace, e.g. edgegap-abc123
}

/** Short-lived push login from POST /v3/container-registry/short-lived-credentials (valid 24 h). */
export interface IssuedRegistryLogin {
    id: string;          // delete the login with this once the push is done
    username: string;
    secret: string;
}

export interface PortSpec {
    name: string;        // "gameport": the key clients read from the deployment or matchmaker assignment
    port: number;
    protocol: 'WS' | 'WSS' | 'TCP' | 'UDP' | 'TCP/UDP' | 'HTTP' | 'HTTPS';
    tlsUpgrade: boolean; // Edgegap terminates TLS, so browser builds can use wss://
}

export interface VersionSpec {
    app: string;
    name: string;
    image: string;       // <project>/<image name>, without registry host or tag
    tag: string;
    registry: RegistryInfo;
    port: PortSpec;
    cpuUnits: number;    // 1024 = 1 vCPU
    memoryMb: number;
    maxDurationMinutes: number;
}

export interface DeploymentStatus {
    requestId: string;
    status: string;      // Status.DEPLOYING, Status.READY, Status.ERROR, ...
    ready: boolean;
    error: boolean;
    fqdn: string;
    publicIp: string;
    ports: Record<string, { external: number; internal: number; protocol: string; tls_upgrade?: boolean }>;
    message: string;
}

export class EdgegapApiError extends Error {
    constructor(public status: number, public body: string, what: string) {
        super(`${what}: HTTP ${status} ${body.slice(0, 300)}`);
    }
}

export class EdgegapApi {
    private auth: string;

    // Accepts the token as the dashboard shows it ("token <uuid>") or the bare UUID.
    constructor(token: string) {
        const t = token.trim();
        this.auth = t.toLowerCase().startsWith('token ') ? t : `token ${t}`;
    }

    private async request(method: string, path: string, body?: unknown, what = `${method} ${path}`): Promise<any> {
        const res = await fetch(API_BASE + path, {
            method,
            headers: {
                Authorization: this.auth,
                Accept: 'application/json',
                ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
            },
            body: body !== undefined ? JSON.stringify(body) : undefined,
        });
        const text = await res.text();
        if (!res.ok) throw new EdgegapApiError(res.status, text, what);
        return text ? JSON.parse(text) : {};
    }

    /**
     * Checks the token and returns the organization's registry (host and project), creating the
     * registry first if the organization has none (POST /v3/container-registry is safe to repeat).
     * Any API token works: the push login comes from issueRegistryLogin().
     */
    async verifyAndGetRegistry(): Promise<RegistryInfo> {
        const c = await this.request('POST', '/v3/container-registry', undefined, 'Container registry');
        const info = {
            registryUrl: String(c.registry_host || 'registry.edgegap.com').replace(/^https?:\/\//, '').replace(/\/+$/, ''),
            project: String(c.project || ''),
        };
        if (!info.project) throw new Error('Edgegap returned no registry project for this organization.');
        return info;
    }

    /** A short-lived push login (24 h). Delete it with deleteRegistryLogin() once the push is done. */
    async issueRegistryLogin(label = 'cocos-plugin'): Promise<IssuedRegistryLogin> {
        const c = await this.request('POST', '/v3/container-registry/short-lived-credentials', { label }, 'Registry login');
        if (!c.id || !c.username || !c.secret) throw new Error('Edgegap returned an incomplete registry login.');
        return { id: String(c.id), username: String(c.username), secret: String(c.secret) };
    }

    /** The registry refuses the login right away. A login that is already gone (404) is fine. */
    async deleteRegistryLogin(id: string): Promise<void> {
        try {
            await this.request('DELETE', `/v3/container-registry/short-lived-credentials/${encodeURIComponent(id)}`, undefined, 'Delete registry login');
        } catch (e) {
            if (e instanceof EdgegapApiError && e.status === 404) return;
            throw e;
        }
    }

    /** Any valid API token passes; throws EdgegapApiError (401) otherwise. */
    async verifyToken(): Promise<void> {
        await this.request('GET', '/v1/apps?limit=1', undefined, 'Token check');
    }

    async listApps(): Promise<string[]> {
        const r = await this.request('GET', '/v1/apps?limit=100');
        return (r.applications || []).map((a: any) => String(a.name)).filter(Boolean);
    }

    /** Creates the application, or does nothing if it already exists. */
    async ensureApp(name: string): Promise<'created' | 'exists'> {
        try {
            // The API requires "image" (an app icon URL); empty is accepted.
            await this.request('POST', '/v1/app', { name, is_active: true, image: '' }, `Create application ${name}`);
            return 'created';
        } catch (e) {
            if (e instanceof EdgegapApiError && e.status === 409) return 'exists';
            throw e;
        }
    }

    /** Creates the version; if one with that name exists, points it at the new image instead. */
    async upsertVersion(v: VersionSpec): Promise<'created' | 'updated'> {
        const body = {
            name: v.name,
            docker_repository: v.registry.registryUrl,
            docker_image: v.image,
            docker_tag: v.tag,
            // The organization's own registry: Edgegap pulls with its Edgegap registry profile, so no
            // login is stored on the version (and the short-lived push login can be deleted after the push).
            registry_profile: 'Edgegap',
            req_cpu: v.cpuUnits,
            req_memory: v.memoryMb,
            max_duration: v.maxDurationMinutes,
            time_to_deploy: 120,
            ports: [{
                name: v.port.name,
                port: v.port.port,
                protocol: v.port.protocol,
                to_check: true,
                tls_upgrade: v.port.tlsUpgrade,
            }],
        };
        const path = `/v1/app/${encodeURIComponent(v.app)}/version`;
        try {
            await this.request('POST', path, body, `Create version ${v.app}/${v.name}`);
            return 'created';
        } catch (e) {
            if (!(e instanceof EdgegapApiError && e.status === 409)) throw e;
            await this.request('PATCH', `${path}/${encodeURIComponent(v.name)}`, body, `Update version ${v.app}/${v.name}`);
            return 'updated';
        }
    }

    async publicIp(): Promise<string> {
        const r = await this.request('GET', '/v1/ip');
        return String(r.public_ip || '');
    }

    /** Starts one server near the given player IPs. Returns the request ID. */
    async deploy(app: string, version: string, ips: string[], tags: string[]): Promise<string> {
        const r = await this.request('POST', '/v2/deployments', {
            application: app,
            version,
            users: ips.map((ip) => ({ user_type: 'ip_address', user_data: { ip_address: ip } })),
            tags,
        }, `Deploy ${app}/${version}`);
        return String(r.request_id);
    }

    async status(requestId: string): Promise<DeploymentStatus> {
        const r = await this.request('GET', `/v1/status/${encodeURIComponent(requestId)}`);
        const status = String(r.current_status || '');
        return {
            requestId,
            status,
            ready: status === 'Status.READY',
            error: status === 'Status.ERROR' || !!r.error,
            fqdn: String(r.fqdn || ''),
            publicIp: String(r.public_ip || ''),
            ports: r.ports || {},
            message: String(r.error_detail || r.error || ''),
        };
    }

    async stop(requestId: string): Promise<void> {
        try {
            await this.request('DELETE', `/v1/stop/${encodeURIComponent(requestId)}`, undefined, `Stop ${requestId}`);
        } catch (e) {
            // 404/410: already gone (it stopped itself or reached its max duration).
            if (e instanceof EdgegapApiError && (e.status === 404 || e.status === 410)) return;
            throw e;
        }
    }
}

/** The address clients connect to: wss://<fqdn>:<external> when TLS Upgrade is on, else the plain scheme. */
export function connectionUrl(s: DeploymentStatus, portName: string): string {
    const p = s.ports[portName];
    if (!p || !s.fqdn) return '';
    // The status API names a WS port "WEBSOCKET" (the version API takes "WS").
    const proto = String(p.protocol || '').toUpperCase();
    if (proto === 'WS' || proto === 'WSS' || proto === 'WEBSOCKET') return `${p.tls_upgrade || proto === 'WSS' ? 'wss' : 'ws'}://${s.fqdn}:${p.external}`;
    if (proto === 'HTTP' || proto === 'HTTPS') return `${p.tls_upgrade || proto === 'HTTPS' ? 'https' : 'http'}://${s.fqdn}:${p.external}`;
    return `${s.fqdn}:${p.external} (${proto})`;
}
