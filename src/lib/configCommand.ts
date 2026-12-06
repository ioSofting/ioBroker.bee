import { createHash } from 'node:crypto';
import {
    applyConfigChanges,
    configPathAllowed,
    INSTANCE_ID,
    MAX_CONFIG_SIZE,
    maskSecrets,
    pointerGet,
    pointerOf,
    sameJson,
    SECRET_MASK,
    secretPaths,
    stableJson,
    type ConfigChange,
    type ReplyMessage,
} from './protocol';

/**
 * Command 'config' of the fleet management: the portal reads the object of an instance once, the person edits it
 * there without admin, and only the changes come back (protocol.ts, ConfigRequest). The secrets never leave the
 * device: the portal sees a mask in their place, and a mask it sends back is the secret that is stored.
 */

/** Most changes in one write */
export const MAX_CONFIG_CHANGES = 500;

/** What js-controller sets on every write of an object: not part of the configuration */
const VOLATILE_KEYS = ['ts', 'from', 'user'];

export type ConfigAnswer = Pick<ReplyMessage, 'message' | 'content' | 'hash'> & { state: 'done' | 'error' };

export function sha256(text: string): string {
    return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** A copy of the instance object without ts, from and user */
export function cleanInstance(obj: unknown): Record<string, unknown> {
    const clean = JSON.parse(JSON.stringify(obj)) as Record<string, unknown>;
    for (const key of VOLATILE_KEYS) {
        delete clean[key];
    }
    return clean;
}

/** What the portal gets of a clean object: stableJson with the secrets masked, and its hash */
export function configContent(clean: Record<string, unknown>): { content: string; hash: string } {
    const content = stableJson(maskSecrets(clean));
    return { content, hash: sha256(content) };
}

function kb(chars: number): string {
    return `${Math.ceil(chars / 1024)} kB`;
}

/**
 * Why a request is refused before the object is read; null if it may run
 *
 * @param req ConfigRequest of the server
 * @param agent name of the adapter of the agent ("bee"): the owner sets it up on the device, never the portal
 */
export function configRefusal(req: unknown, agent: string): string | null {
    const r = req as { action?: unknown; instance?: unknown; changes?: unknown } | null | undefined;
    if (!r || typeof r !== 'object') {
        return 'Unvollständige Anfrage';
    }
    if (r.action !== 'read' && r.action !== 'write') {
        return `Unbekannte Aktion ${String(r.action)}`;
    }
    if (typeof r.instance !== 'string' || !INSTANCE_ID.test(r.instance)) {
        return `Ungültige Instanz ${String(r.instance)}`;
    }
    if (r.action === 'read') {
        return null;
    }
    if (r.instance.split('.')[0] === agent) {
        // its settings are the consent of the owner (remote access, console, AI)
        return `Die Einstellungen von ${r.instance} legt der Besitzer am Gerät fest`;
    }
    if (!Array.isArray(r.changes) || !r.changes.length) {
        return 'Keine Änderungen';
    }
    if (r.changes.length > MAX_CONFIG_CHANGES) {
        return `Zu viele Änderungen auf einmal (${r.changes.length}, höchstens ${MAX_CONFIG_CHANGES})`;
    }
    for (const change of r.changes as unknown[]) {
        if (!change || typeof change !== 'object' || Array.isArray(change)) {
            return 'Ungültige Änderung';
        }
        const path = (change as { path?: unknown }).path;
        if (typeof path !== 'string') {
            return 'Änderung ohne Pfad';
        }
        if (!configPathAllowed(path)) {
            return `${path.slice(0, 200)} lässt sich nicht ändern (nur common und native, nicht name, version und Herkunft)`;
        }
    }
    return null;
}

/** Every string below `value`, with its JSON pointer */
function strings(value: unknown, at: (string | number)[], out: { path: string; text: string }[]): void {
    if (typeof value === 'string') {
        out.push({ path: pointerOf(at), text: value });
    } else if (Array.isArray(value)) {
        value.forEach((v, i) => strings(v, [...at, i], out));
    } else if (value && typeof value === 'object') {
        for (const [k, v] of Object.entries(value)) {
            strings(v, [...at, k], out);
        }
    }
}

/**
 * The object to write: the changes of the portal on the masked object, if what the portal saw there is still so;
 * each mask replaced by the secret it names as it is stored (a row of a table may have moved), and each new value of
 * encryptedNative encrypted. Throws with a message for the portal; the message never holds a value.
 *
 * @param clean the instance object now (cleanInstance)
 * @param changes the changes of the portal (checked by configRefusal)
 * @param encrypt encrypts with the system secret, as js-controller expects it for encryptedNative
 */
export function configToWrite(
    clean: Record<string, unknown>,
    changes: ConfigChange[],
    encrypt: (plain: string) => string,
): Record<string, unknown> {
    const masked = maskSecrets(clean);
    for (const change of changes) {
        if (!sameJson(pointerGet(masked, change.path), change.old)) {
            throw new Error(`Auf dem Gerät hat sich ${change.path} inzwischen geändert: die Konfiguration neu holen`);
        }
    }
    const next = applyConfigChanges(masked, changes);

    const stored = new Set(secretPaths(clean));
    const storedEncrypted = new Set(secretPaths(clean, false));
    // where secrets are after the changes (a mask and a secret are both strings that are not empty)
    const secret = new Set(secretPaths(next));
    const encrypted = new Set(secretPaths(next, false));

    const found: { path: string; text: string }[] = [];
    strings(next.native, ['native'], found);
    strings(next.common, ['common'], found);
    const restored = new Set<string>();
    const puts: ConfigChange[] = [];
    for (const { path, text } of found) {
        if (!text.startsWith(SECRET_MASK)) {
            continue;
        }
        const from = text.slice(SECRET_MASK.length);
        if (!stored.has(from)) {
            throw new Error(`Das Geheimnis unter ${path} ist nicht mehr da: neu eingeben`);
        }
        // only to a secret of the same kind: never into a field the portal sees, nor unencrypted where js-controller decrypts
        if (!secret.has(path) || storedEncrypted.has(from) !== encrypted.has(path)) {
            throw new Error(`Das Geheimnis von ${from} lässt sich nicht nach ${path} übernehmen`);
        }
        restored.add(path);
        puts.push({ path, value: pointerGet(clean, from) });
    }
    for (const path of encrypted) {
        if (!restored.has(path)) {
            // a new value the person typed in the portal
            puts.push({ path, value: encrypt(pointerGet(next, path) as string) });
        }
    }
    return puts.length ? applyConfigChanges(next, puts) : next;
}

/**
 * The instance object as js-controller stores it. getForeignObject removes protectedNative for every adapter but
 * admin and a few others: a write of that object would delete the secrets. The view of the instances keeps them.
 *
 * @param adapter the agent
 * @param id e.g. system.adapter.hm-rpc.0
 */
export async function readInstanceObject(adapter: ioBroker.Adapter, id: string): Promise<ioBroker.Object | null> {
    const view = await adapter.getObjectViewAsync('system', 'instance', { startkey: id, endkey: id });
    const obj = view?.rows?.find(r => r.id === id)?.value as ioBroker.Object | undefined;
    return obj?.type === 'instance' ? obj : null;
}

/**
 * Carries out a request of the command 'config' (read or write); never throws
 *
 * @param adapter the agent
 * @param req ConfigRequest of the server
 */
export async function runConfigCommand(adapter: ioBroker.Adapter, req: unknown): Promise<ConfigAnswer> {
    try {
        const refusal = configRefusal(req, adapter.name);
        if (refusal) {
            return { state: 'error', message: refusal };
        }
        const { action, instance, changes } = req as {
            action: 'read' | 'write';
            instance: string;
            changes?: ConfigChange[];
        };
        const id = `system.adapter.${instance}`;
        const obj = await readInstanceObject(adapter, id);
        if (!obj) {
            return { state: 'error', message: `Instanz ${instance} gibt es auf dem Gerät nicht` };
        }
        const clean = cleanInstance(obj);
        if (action === 'read') {
            const { content, hash } = configContent(clean);
            const bytes = Buffer.byteLength(content);
            if (bytes > MAX_CONFIG_SIZE) {
                return {
                    state: 'error',
                    message: `Die Konfiguration von ${instance} ist zu groß (${kb(bytes)}, höchstens ${kb(MAX_CONFIG_SIZE)})`,
                };
            }
            return { state: 'done', message: `Konfiguration von ${instance} (${kb(bytes)})`, content, hash };
        }
        const next = configToWrite(clean, changes!, plain => adapter.encrypt(plain));
        const size = Buffer.byteLength(configContent(next).content);
        if (size > MAX_CONFIG_SIZE) {
            return {
                state: 'error',
                message: `Die Konfiguration von ${instance} würde zu groß (${kb(size)}, höchstens ${kb(MAX_CONFIG_SIZE)})`,
            };
        }
        if (sameJson(next, clean)) {
            // a write that changes nothing would only restart the instance
            return {
                state: 'done',
                message: 'Nichts zu ändern: das steht auf dem Gerät schon so',
                hash: configContent(clean).hash,
            };
        }
        await adapter.setForeignObjectAsync(id, next as unknown as ioBroker.SettableObject);
        // js-controller restarts the instance itself; the hash is of what is stored now
        const after = await readInstanceObject(adapter, id);
        const n = changes!.length;
        return {
            state: 'done',
            message: `${n === 1 ? '1 Änderung' : `${n} Änderungen`} geschrieben`,
            hash: configContent(after ? cleanInstance(after) : next).hash,
        };
    } catch (e) {
        return { state: 'error', message: String((e as Error)?.message || e) };
    }
}
