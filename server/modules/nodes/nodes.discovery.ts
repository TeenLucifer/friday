import dgram from 'node:dgram';
import os from 'node:os';

import {
  isValidPeerId,
  validateNodeUrl,
  type NodesService,
} from '@/modules/nodes/nodes.service.js';

export const LAN_DISCOVERY_MULTICAST_ADDR = '239.255.77.77';
export const LAN_DISCOVERY_DEFAULT_PORT = 41234;
export const LAN_DISCOVERY_BEACON_INTERVAL_MS = 5_000;
export const LAN_DISCOVERY_PEER_TTL_MS = 20_000;
const IP_CHASE_COOLDOWN_MS = 10_000;

export type LanDiscoveryBeacon = {
  service: 'friday-peer';
  version: 1;
  peerId: string;
  machineName: string;
  platform: string;
  urls: string[];
  port: number;
  protocol: 'http' | 'https';
};

export type DiscoveredLanPeer = {
  peerId: string;
  machineName: string;
  platform: string;
  url: string;
  urls: string[];
  lastSeenAt: string;
};

type InternalDiscoveredPeer = DiscoveredLanPeer & {
  lastSeenMs: number;
};

export type LanDiscoveryOptions = {
  nodesService: NodesService;
  port?: number;
  multicastAddress?: string;
  beaconIntervalMs?: number;
  peerTtlMs?: number;
  probeTimeoutMs?: number;
  allowInTest?: boolean;
  now?: () => number;
};

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    value = ((value << 8) | n) >>> 0;
  }
  return value;
}

function intToIpv4(value: number): string {
  return [
    (value >>> 24) & 255,
    (value >>> 16) & 255,
    (value >>> 8) & 255,
    value & 255,
  ].join('.');
}

/** Computes LAN broadcast targets (multicast group + subnet directed broadcasts + limited broadcast). */
export function computeLanBroadcastAddresses(
  multicastAddress = LAN_DISCOVERY_MULTICAST_ADDR,
  readInterfaces: () => NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces,
): string[] {
  const targets = new Set<string>([multicastAddress, '255.255.255.255']);
  let interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = {};
  try {
    interfaces = readInterfaces() ?? {};
  } catch {
    interfaces = {};
  }
  for (const entries of Object.values(interfaces)) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!entry || entry.internal) continue;
      const family = String(entry.family);
      if (family !== 'IPv4' && family !== '4') continue;
      const ipInt = ipv4ToInt(entry.address);
      const maskInt = ipv4ToInt(entry.netmask);
      if (ipInt === null || maskInt === null) continue;
      if (entry.address.startsWith('127.') || entry.address.startsWith('169.254.')) continue;
      const broadcastInt = (ipInt | (~maskInt & 0xffffffff)) >>> 0;
      const broadcastIp = intToIpv4(broadcastInt);
      if (broadcastIp !== '0.0.0.0' && broadcastIp !== '127.255.255.255') {
        targets.add(broadcastIp);
      }
    }
  }
  return Array.from(targets);
}

/** Parses and validates an incoming non-sensitive UDP LAN discovery beacon. */
export function parseDiscoveryBeacon(
  raw: Buffer | string,
  senderAddress?: string,
): LanDiscoveryBeacon | null {
  try {
    const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
    if (!text || text.length > 8_192) return null;
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (parsed.service !== 'friday-peer' || parsed.version !== 1) return null;

    const peerId = typeof parsed.peerId === 'string' ? parsed.peerId.trim() : '';
    if (!isValidPeerId(peerId)) return null;

    const protocol: 'http' | 'https' = parsed.protocol === 'https' ? 'https' : 'http';
    const port = typeof parsed.port === 'number' && Number.isInteger(parsed.port) && parsed.port > 0 && parsed.port <= 65535
      ? parsed.port
      : 3001;
    const machineName = typeof parsed.machineName === 'string' && parsed.machineName.trim()
      ? parsed.machineName.trim()
      : peerId;
    const platform = typeof parsed.platform === 'string' && parsed.platform.trim()
      ? parsed.platform.trim()
      : 'unknown';

    const urls: string[] = [];
    const pushUrl = (candidate: string) => {
      try {
        const normalized = validateNodeUrl(candidate);
        if (!urls.includes(normalized)) {
          urls.push(normalized);
        }
      } catch {
        // Ignore invalid URLs.
      }
    };

    if (Array.isArray(parsed.urls)) {
      for (const item of parsed.urls) {
        if (typeof item === 'string' && item.trim()) {
          pushUrl(item.trim());
        }
      }
    }

    const cleanSenderIp = typeof senderAddress === 'string'
      ? senderAddress.trim().replace(/^::ffff:/i, '')
      : '';
    if (
      cleanSenderIp
      && ipv4ToInt(cleanSenderIp) !== null
      && !cleanSenderIp.startsWith('127.')
      && !cleanSenderIp.startsWith('169.254.')
    ) {
      pushUrl(`${protocol}://${cleanSenderIp}:${port}`);
    }

    if (urls.length === 0) return null;

    return {
      service: 'friday-peer',
      version: 1,
      peerId,
      machineName,
      platform,
      urls,
      port,
      protocol,
    };
  } catch {
    return null;
  }
}

/**
 * Zero-dependency Node UDP LAN discovery service for FRIDAY P2P nodes:
 * - Periodically broadcasts non-sensitive peer presence beacons (never transmits tokens/secrets).
 * - Automatically chases DHCP IP changes for already-paired offline peers using their stored tokens.
 * - Exposes currently visible unpaired LAN peers for 1-click pairing in Node Manager.
 */
export function createLanDiscoveryService(options: LanDiscoveryOptions) {
  const {
    nodesService,
    multicastAddress = LAN_DISCOVERY_MULTICAST_ADDR,
    beaconIntervalMs = LAN_DISCOVERY_BEACON_INTERVAL_MS,
    peerTtlMs = LAN_DISCOVERY_PEER_TTL_MS,
    probeTimeoutMs = 2_000,
    allowInTest = false,
  } = options;
  const discoveryPort = options.port
    ?? (Number.parseInt(process.env.FRIDAY_DISCOVERY_PORT || String(LAN_DISCOVERY_DEFAULT_PORT), 10) || LAN_DISCOVERY_DEFAULT_PORT);
  const now = options.now ?? (() => Date.now());

  const discoveredPeers = new Map<string, InternalDiscoveredPeer>();
  const lastIpChaseAt = new Map<string, number>();
  const inFlightIpChases = new Set<string>();

  let socket: dgram.Socket | null = null;
  let beaconTimer: ReturnType<typeof setInterval> | null = null;
  let started = false;

  function buildSelfBeacon(): LanDiscoveryBeacon {
    const selfInfo = nodesService.getSelfPairingInfo();
    return {
      service: 'friday-peer',
      version: 1,
      peerId: selfInfo.peerId,
      machineName: selfInfo.machineName,
      platform: selfInfo.platform,
      urls: selfInfo.urls,
      port: selfInfo.port,
      protocol: nodesService.getLocalServerProtocol(),
    };
  }

  function pruneExpiredPeers(currentMs = now()): void {
    for (const [peerId, entry] of discoveredPeers.entries()) {
      if (currentMs - entry.lastSeenMs > peerTtlMs) {
        discoveredPeers.delete(peerId);
      }
    }
  }

  async function maybeChasePairedPeerIp(beacon: LanDiscoveryBeacon): Promise<void> {
    const storedNodes = nodesService.listStoredRemoteNodes();
    const matched = storedNodes.find(
      (node) => node.id === beacon.peerId || node.peerId === beacon.peerId,
    );
    if (!matched) return;

    const currentStatus = nodesService.getLastKnownStatus(matched.id);
    const storedUrlInBeacon = beacon.urls.includes(matched.url);
    // Skip chasing only when the stored URL is STILL advertised and the peer is online/unknown.
    // When `!storedUrlInBeacon` (peer switched IP/Wi-Fi), always chase under cooldown even if
    // `currentStatus` is still stale `'online'`.
    if (storedUrlInBeacon && (currentStatus === 'online' || currentStatus === undefined)) {
      return;
    }

    const currentMs = now();
    const lastAttempt = lastIpChaseAt.get(matched.id) ?? 0;
    if (inFlightIpChases.has(matched.id) || currentMs - lastAttempt < IP_CHASE_COOLDOWN_MS) {
      return;
    }

    lastIpChaseAt.set(matched.id, currentMs);
    inFlightIpChases.add(matched.id);
    try {
      const candidateUrls = [
        ...beacon.urls.filter((url) => url !== matched.url),
        ...(storedUrlInBeacon ? [matched.url] : []),
      ];
      for (const candidateUrl of candidateUrls) {
        const probe = await nodesService
          .probeNode(
            { url: candidateUrl, token: matched.token, insecureTls: matched.insecureTls },
            probeTimeoutMs,
          )
          .catch(() => ({ ok: false, latencyMs: 0 }));
        if (probe.ok) {
          await nodesService.refreshPairedNodeUrl(matched.id, candidateUrl, {
            machineName: beacon.machineName,
            platform: beacon.platform,
            peerId: beacon.peerId,
          });
          break;
        }
      }
    } finally {
      inFlightIpChases.delete(matched.id);
    }
  }

  /** Processes an incoming UDP beacon frame (exposed directly for deterministic unit testing). */
  async function handleBeaconMessage(
    raw: Buffer | string,
    rinfo?: { address?: string },
  ): Promise<DiscoveredLanPeer | null> {
    const beacon = parseDiscoveryBeacon(raw, rinfo?.address);
    if (!beacon) return null;

    const selfId = nodesService.getSelfId();
    if (beacon.peerId === selfId) {
      return null;
    }

    const currentMs = now();
    pruneExpiredPeers(currentMs);
    const record: InternalDiscoveredPeer = {
      peerId: beacon.peerId,
      machineName: beacon.machineName,
      platform: beacon.platform,
      url: beacon.urls[0],
      urls: beacon.urls,
      lastSeenAt: new Date(currentMs).toISOString(),
      lastSeenMs: currentMs,
    };
    discoveredPeers.set(beacon.peerId, record);

    await maybeChasePairedPeerIp(beacon);
    return {
      peerId: record.peerId,
      machineName: record.machineName,
      platform: record.platform,
      url: record.url,
      urls: [...record.urls],
      lastSeenAt: record.lastSeenAt,
    };
  }

  function getDiscoveredUnpairedPeers(): DiscoveredLanPeer[] {
    const currentMs = now();
    pruneExpiredPeers(currentMs);
    const storedNodes = nodesService.listStoredRemoteNodes();
    const pairedIds = new Set<string>();
    const pairedUrls = new Set<string>();
    for (const node of storedNodes) {
      pairedIds.add(node.id);
      if (node.peerId) pairedIds.add(node.peerId);
      pairedUrls.add(node.url.trim().replace(/\/+$/, ''));
    }

    const result: DiscoveredLanPeer[] = [];
    for (const entry of discoveredPeers.values()) {
      if (pairedIds.has(entry.peerId)) continue;
      if (entry.urls.some((u) => pairedUrls.has(u.trim().replace(/\/+$/, '')))) continue;
      result.push({
        peerId: entry.peerId,
        machineName: entry.machineName,
        platform: entry.platform,
        url: entry.url,
        urls: [...entry.urls],
        lastSeenAt: entry.lastSeenAt,
      });
    }
    result.sort((a, b) => a.machineName.localeCompare(b.machineName) || a.peerId.localeCompare(b.peerId));
    return result;
  }

  function sendBeaconOnce(): void {
    if (!socket) return;
    const beacon = buildSelfBeacon();
    if (beacon.urls.length === 0) return;
    const payload = Buffer.from(JSON.stringify(beacon), 'utf8');
    const targets = computeLanBroadcastAddresses(multicastAddress);
    for (const targetAddr of targets) {
      try {
        socket.send(payload, discoveryPort, targetAddr, () => {
          // Best-effort UDP send: ignore individual interface errors.
        });
      } catch {
        // Best-effort UDP send.
      }
    }
  }

  function start(): void {
    if (started) return;
    if (!allowInTest && (process.env.NODE_ENV === 'test' || process.env.FRIDAY_DISABLE_DISCOVERY === '1')) {
      return;
    }
    started = true;

    let udp: dgram.Socket;
    try {
      udp = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    } catch (error) {
      console.warn(
        '[WARN] LAN discovery UDP socket creation failed (degrading gracefully):',
        error instanceof Error ? error.message : String(error),
      );
      started = false;
      return;
    }

    socket = udp;
    udp.on('error', (error) => {
      console.warn(
        '[WARN] LAN discovery UDP socket error (degrading gracefully):',
        error.message,
      );
      if (socket === udp) {
        stop();
      }
    });

    udp.on('message', (msg, rinfo) => {
      void handleBeaconMessage(msg, rinfo).catch(() => undefined);
    });

    udp.on('listening', () => {
      if (socket !== udp) return;
      try {
        udp.setBroadcast(true);
      } catch {
        // Non-fatal.
      }
      try {
        udp.setMulticastTTL(1);
        udp.addMembership(multicastAddress);
      } catch {
        // Multicast join may fail on restricted interfaces; broadcast still works.
      }
      udp.unref();
      sendBeaconOnce();
      beaconTimer = setInterval(() => {
        sendBeaconOnce();
      }, beaconIntervalMs);
      beaconTimer.unref?.();
    });

    try {
      udp.bind(discoveryPort);
    } catch (error) {
      console.warn(
        '[WARN] LAN discovery UDP bind failed (degrading gracefully):',
        error instanceof Error ? error.message : String(error),
      );
      stop();
    }
  }

  function stop(): void {
    started = false;
    if (beaconTimer) {
      clearInterval(beaconTimer);
      beaconTimer = null;
    }
    const active = socket;
    socket = null;
    if (active) {
      try {
        active.dropMembership(multicastAddress);
      } catch {
        // Ignore dropMembership errors if never joined.
      }
      try {
        active.close();
      } catch {
        // Ignore close errors.
      }
    }
  }

  return {
    start,
    stop,
    buildSelfBeacon,
    handleBeaconMessage,
    getDiscoveredUnpairedPeers,
  };
}

export type LanDiscoveryService = ReturnType<typeof createLanDiscoveryService>;
