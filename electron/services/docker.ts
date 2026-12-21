import type {
  ContainerHealth,
  ContainerInfo,
  ContainerRuntimeStatus,
  HostMetrics,
  ProjectConfig,
} from '../../src/shared/types';
import { resolveProjectRoot } from './skills';
import { execRemote, shellQuote } from './ssh';

const MARKERS = {
  HOST: '___BENRI_HOST___',
  RUNTIME: '___BENRI_RUNTIME___',
  PS: '___BENRI_PS___',
  INSPECT: '___BENRI_INSPECT___',
  STATS: '___BENRI_STATS___',
  ERR: '___BENRI_ERR___',
} as const;

export async function resolveProjectDiskPath(project: ProjectConfig): Promise<string | null> {
  // Only server-wide views should default to the root filesystem.
  if (
    !project.repositoryPath &&
    !project.orcaRepoPath?.trim() &&
    !project.orcaRepoId &&
    !project.orcaRepoName
  )
    return '/';
  const root = await resolveProjectRoot(project).catch(() => null);
  return root?.startsWith('/') && !root.includes('\0') ? root : null;
}

export function buildRemoteContainerAndHostScript(diskPath: string | null): string {
  return `
printf '%s\\n' '${MARKERS.HOST}'
printf 'HOSTNAME=%s\\n' "$(hostname 2>/dev/null || echo unknown)"
printf 'OS=%s\\n' "$(uname -s 2>/dev/null || echo unknown)"
printf 'UPTIME=%s\\n' "$(uptime 2>/dev/null | tr '\\n' ' ')"
if [ -r /proc/meminfo ]; then
  awk '/MemTotal|MemAvailable/ {print $1 " " $2}' /proc/meminfo
elif command -v sysctl >/dev/null 2>&1; then
  printf 'MEM_TOTAL_BYTES=%s\\n' "$(sysctl -n hw.memsize 2>/dev/null || echo 0)"
fi
DISK_PATH=${shellQuote(diskPath ?? '')}
if [ -n "$DISK_PATH" ]; then
  printf 'DISK=%s\\n' "$(df -Pk "$DISK_PATH" 2>/dev/null | tail -n 1)"
fi

printf '%s\\n' '${MARKERS.RUNTIME}'
RT=""
if command -v docker >/dev/null 2>&1; then
  RT="docker"
elif command -v podman >/dev/null 2>&1; then
  RT="podman"
fi
printf '%s\\n' "$RT"

if [ -n "$RT" ]; then
  printf '%s\\n' '${MARKERS.PS}'
  # Avoid Docker's full JSON template, which implicitly requests costly per-container
  # disk sizes even with --size=false on many Docker CLI versions.
  # Keep relay/src/docker.rs in sync.
  if [ "$RT" = "docker" ]; then
    PS_OUT="$($RT ps -a --no-trunc --format '{"ID":{{json .ID}},"Names":{{json .Names}},"Image":{{json .Image}},"State":{{json .State}},"Status":{{json .Status}},"RunningFor":{{json .RunningFor}},"Ports":{{json .Ports}},"Mounts":{{json .Mounts}},"Labels":{{json .Labels}}}' 2>&1)"
  else
    PS_OUT="$($RT ps -a --no-trunc --format '{{json .}}' 2>&1)"
  fi
  PS_RC=$?
  if [ "$PS_RC" -ne 0 ]; then
    printf '%s\\n' '${MARKERS.ERR}'
    printf '%s\\n' "$PS_OUT"
  else
    printf '%s\\n' "$PS_OUT"
    IDS="$($RT ps -aq 2>/dev/null)"
    printf '%s\\n' '${MARKERS.INSPECT}'
    if [ -n "$IDS" ]; then
      $RT inspect --format '{{json .}}' $IDS 2>/dev/null || true
    fi
    printf '%s\\n' '${MARKERS.STATS}'
    RUNNING_IDS="$($RT ps -q 2>/dev/null)"
    if [ -n "$RUNNING_IDS" ]; then
      $RT stats --no-stream --no-trunc --format '{{json .}}' $RUNNING_IDS 2>/dev/null || true
    fi
  fi
fi
`.trim();
}

function extractSection(stdout: string, marker: string, allMarkers: string[]): string {
  const startIdx = stdout.indexOf(marker);
  if (startIdx === -1) return '';
  const contentStart = startIdx + marker.length;
  let endIdx = stdout.length;
  for (const m of allMarkers) {
    if (m === marker) continue;
    const idx = stdout.indexOf(m, contentStart);
    if (idx !== -1 && idx < endIdx) {
      endIdx = idx;
    }
  }
  return stdout.slice(contentStart, endIdx).trim();
}

function parsePercent(raw: string | undefined): number | null {
  if (!raw) return null;
  const cleaned = raw.replace('%', '').trim();
  const num = Number.parseFloat(cleaned);
  return Number.isFinite(num) ? num : null;
}

function parseLabelsString(raw: string | undefined): Record<string, string> {
  if (!raw) return {};
  const labels: Record<string, string> = {};
  for (const entry of raw.split(',')) {
    const eq = entry.indexOf('=');
    if (eq > 0) {
      labels[entry.slice(0, eq).trim()] = entry.slice(eq + 1).trim();
    }
  }
  return labels;
}

function deriveHealth(state: string, statusText: string, inspectHealth?: string): ContainerHealth {
  const h = (inspectHealth ?? '').toLowerCase();
  if (h === 'healthy') return 'healthy';
  if (h === 'unhealthy') return 'unhealthy';
  if (h === 'starting') return 'starting';

  const stLower = statusText.toLowerCase();
  if (stLower.includes('(unhealthy)')) return 'unhealthy';
  if (stLower.includes('(healthy)')) return 'healthy';
  if (stLower.includes('(health: starting)')) return 'starting';

  const s = state.toLowerCase();
  if (s === 'running') return 'running';
  if (s === 'restarting') return 'restarting';
  if (s === 'paused') return 'paused';
  if (s === 'exited' || s === 'created') return 'exited';
  if (s === 'dead') return 'dead';
  return 'unknown';
}

function hostFields(lines: string[]) {
  let hostname = 'unknown';
  let os = 'unknown';
  let uptimeRaw = '';
  let memTotalKb: number | null = null;
  let memAvailKb: number | null = null;
  let memTotalBytes: number | null = null;
  let diskLine = '';

  for (const line of lines) {
    const match = line.match(
      /^(HOSTNAME=|UPTIME=|OS=|DISK=|MemTotal:|MemAvailable:|MEM_TOTAL_BYTES=)(.*)$/
    );
    if (!match) continue;
    const value = match[2].trim();
    switch (match[1]) {
      case 'HOSTNAME=':
        hostname = value;
        break;
      case 'OS=':
        os = value;
        break;
      case 'UPTIME=':
        uptimeRaw = value;
        break;
      case 'DISK=':
        diskLine = value;
        break;
      case 'MemTotal:': {
        const n = Number.parseInt(value, 10);
        if (Number.isFinite(n)) memTotalKb = n;
        break;
      }
      case 'MemAvailable:': {
        const n = Number.parseInt(value, 10);
        if (Number.isFinite(n)) memAvailKb = n;
        break;
      }
      case 'MEM_TOTAL_BYTES=': {
        const n = Number.parseInt(value, 10);
        if (Number.isFinite(n) && n > 0) memTotalBytes = n;
        break;
      }
    }
  }
  return { hostname, os, uptimeRaw, diskLine, memTotalKb, memAvailKb, memTotalBytes };
}

function diskMetrics(diskLine: string) {
  let diskUsedPercent: number | null = null;
  let diskSummary = '—';
  let diskDevice: string | null = null;
  let diskMount: string | null = null;
  // df -Pk has four numeric fields between the device and mount, both of which can contain spaces.
  const disk = diskLine.match(/^(.+?)\s+(\d+)\s+(\d+)\s+-?\d+\s+(\d+(?:\.\d+)?)%\s+(.+)$/);
  if (disk && Number(disk[2]) > 0) {
    const [, device, totalKb, usedKb, pct, mount] = disk;
    diskDevice = device;
    diskMount = mount;
    diskUsedPercent = Math.round(Number(pct));
    const usedGb = (Number(usedKb) / (1024 * 1024)).toFixed(1);
    const totalGb = (Number(totalKb) / (1024 * 1024)).toFixed(1);
    diskSummary = `${usedGb} / ${totalGb} GB`;
  }

  return { diskDevice, diskMount, diskUsedPercent, diskSummary };
}

function memoryMetrics({ memTotalKb, memAvailKb, memTotalBytes }: ReturnType<typeof hostFields>) {
  let memTotalMb: number | null = null;
  let memUsedMb: number | null = null;
  let memPercent: number | null = null;
  if (memTotalKb && memTotalKb > 0) {
    memTotalMb = Math.round(memTotalKb / 1024);
    if (memAvailKb !== null) {
      memUsedMb = Math.round((memTotalKb - memAvailKb) / 1024);
      memPercent = Math.round(((memTotalKb - memAvailKb) / memTotalKb) * 100);
    }
  } else if (memTotalBytes && memTotalBytes > 0) {
    memTotalMb = Math.round(memTotalBytes / (1024 * 1024));
  }

  return { memTotalMb, memUsedMb, memPercent };
}

function parseHostMetrics(section: string, diskPath: string | null): HostMetrics | null {
  if (!section) return null;
  const lines = section
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const fields = hostFields(lines);
  const { hostname, os, uptimeRaw, diskLine } = fields;
  let uptimeText = uptimeRaw;
  let loadAvg = '—';
  const loadMatch = uptimeRaw.match(/load averages?:\s*(.+)$/i);
  if (loadMatch) {
    loadAvg = loadMatch[1].trim();
  }
  const upMatch = uptimeRaw.match(/up\s+(.+?),\s+\d+\s+user/i);
  if (upMatch) {
    uptimeText = upMatch[1].trim();
  }

  return {
    hostname,
    os,
    uptimeText: uptimeText || '—',
    loadAvg,
    ...memoryMetrics(fields),
    diskPath,
    ...diskMetrics(diskLine),
  };
}

interface RawPsRow {
  ID?: string;
  Names?: string;
  Image?: string;
  State?: string;
  Status?: string;
  RunningFor?: string;
  Ports?: string;
  Labels?: string;
  Mounts?: string;
}

interface RawStatsRow {
  ID?: string;
  Container?: string;
  Name?: string;
  CPUPerc?: string;
  MemUsage?: string;
  MemPerc?: string;
  NetIO?: string;
  BlockIO?: string;
  PIDs?: string;
}

interface RawInspectRow {
  Id?: string;
  Name?: string;
  RestartCount?: number;
  State?: {
    Status?: string;
    OOMKilled?: boolean;
    Health?: {
      Status?: string;
    };
  };
  Mounts?: Array<{ Source?: string; Destination?: string }>;
  Config?: {
    Labels?: Record<string, string>;
  };
}

function containerUsage(stats?: RawStatsRow) {
  const pidsParsed = stats?.PIDs ? Number.parseInt(stats.PIDs, 10) : null;
  return {
    cpuPercent: parsePercent(stats?.CPUPerc),
    cpuText: stats?.CPUPerc ?? '—',
    memUsageText: stats?.MemUsage ?? '—',
    memPercent: parsePercent(stats?.MemPerc),
    netIo: stats?.NetIO ?? '—',
    blockIo: stats?.BlockIO ?? '—',
    pids: pidsParsed !== null && Number.isFinite(pidsParsed) ? pidsParsed : null,
  };
}

function parseJsonLines<T>(section: string): T[] {
  const rows: T[] = [];
  if (!section) return rows;
  for (const line of section.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      rows.push(JSON.parse(trimmed) as T);
    } catch {
      // skip malformed line
    }
  }
  return rows;
}

export function parseContainerAndHostProbe(
  stdout: string,
  diskPath: string | null = '/'
): {
  host: HostMetrics | null;
  containerRuntime: ContainerRuntimeStatus;
  containers: ContainerInfo[];
} {
  const allMarkers = Object.values(MARKERS);
  const hostSection = extractSection(stdout, MARKERS.HOST, allMarkers);
  const runtimeRaw = extractSection(stdout, MARKERS.RUNTIME, allMarkers).trim();
  const errSection = extractSection(stdout, MARKERS.ERR, allMarkers);
  const psSection = extractSection(stdout, MARKERS.PS, allMarkers);
  const inspectSection = extractSection(stdout, MARKERS.INSPECT, allMarkers);
  const statsSection = extractSection(stdout, MARKERS.STATS, allMarkers);

  const host = parseHostMetrics(hostSection, diskPath);

  if (runtimeRaw !== 'docker' && runtimeRaw !== 'podman') {
    return {
      host,
      containerRuntime: {
        available: false,
        runtime: null,
        error: 'Neither docker nor podman was found on the remote host.',
      },
      containers: [],
    };
  }

  if (errSection) {
    return {
      host,
      containerRuntime: {
        available: false,
        runtime: runtimeRaw,
        error: errSection,
      },
      containers: [],
    };
  }

  const psRows = parseJsonLines<RawPsRow>(psSection);
  const inspectRows = parseJsonLines<RawInspectRow>(inspectSection);
  const statsRows = parseJsonLines<RawStatsRow>(statsSection);

  const inspectById = new Map<string, RawInspectRow>();
  for (const row of inspectRows) {
    if (row.Id) {
      inspectById.set(row.Id, row);
      inspectById.set(row.Id.slice(0, 12), row);
    }
  }

  const statsById = new Map<string, RawStatsRow>();
  for (const row of statsRows) {
    const id = row.ID ?? row.Container;
    if (id) {
      statsById.set(id, row);
      statsById.set(id.slice(0, 12), row);
    }
    if (row.Name) {
      statsById.set(row.Name.replace(/^\//, ''), row);
    }
  }

  const containers: ContainerInfo[] = psRows.map((ps) => {
    const id = ps.ID ?? '';
    const shortId = id.slice(0, 12);
    const name = (ps.Names ?? shortId).replace(/^\//, '');
    const inspect = inspectById.get(id) ?? inspectById.get(shortId);
    const stats = statsById.get(id) ?? statsById.get(shortId) ?? statsById.get(name);

    const state = ps.State ?? inspect?.State?.Status ?? 'unknown';
    const statusText = ps.Status ?? state;
    const health = deriveHealth(state, statusText, inspect?.State?.Health?.Status);

    const mountsFromInspect = (inspect?.Mounts ?? [])
      .map((m) => m.Source)
      .filter((s): s is string => Boolean(s));
    const mountsFromPs = (ps.Mounts ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const mounts = Array.from(new Set([...mountsFromInspect, ...mountsFromPs]));

    const labels = {
      ...parseLabelsString(ps.Labels),
      ...(inspect?.Config?.Labels ?? {}),
    };

    return {
      id,
      shortId,
      name,
      image: ps.Image ?? 'unknown',
      state,
      statusText,
      health,
      runningFor: ps.RunningFor ?? '',
      ports: ps.Ports ?? '',
      ...containerUsage(stats),
      restartCount: inspect?.RestartCount ?? 0,
      oomKilled: Boolean(inspect?.State?.OOMKilled),
      mounts,
      labels,
      runtime: runtimeRaw,
    };
  });

  // Sort: unhealthy first, then starting/restarting, then running/healthy, then exited
  const rank: Record<ContainerHealth, number> = {
    unhealthy: 0,
    dead: 1,
    restarting: 2,
    starting: 3,
    running: 4,
    healthy: 5,
    paused: 6,
    exited: 7,
    unknown: 8,
  };
  containers.sort((a, b) => {
    const r = rank[a.health] - rank[b.health];
    return r !== 0 ? r : a.name.localeCompare(b.name);
  });

  return {
    host,
    containerRuntime: {
      available: true,
      runtime: runtimeRaw,
      error: null,
    },
    containers,
  };
}

export async function fetchContainerAndHostSnapshot(project: ProjectConfig): Promise<{
  connected: boolean;
  connectionError: string | null;
  host: HostMetrics | null;
  containerRuntime: ContainerRuntimeStatus;
  containers: ContainerInfo[];
}> {
  const diskPath = await resolveProjectDiskPath(project);
  const res = await execRemote(project, buildRemoteContainerAndHostScript(diskPath), 18000);
  if (!res.ok) {
    return {
      connected: false,
      connectionError: res.error ?? 'SSH connection failed',
      host: null,
      containerRuntime: { available: false, runtime: null, error: null },
      containers: [],
    };
  }

  const parsed = parseContainerAndHostProbe(res.stdout, diskPath);
  return {
    connected: true,
    connectionError: null,
    ...parsed,
  };
}
