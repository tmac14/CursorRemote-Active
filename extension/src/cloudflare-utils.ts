import { existsSync, readFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

/** Extract quick-tunnel public URL from cloudflared stdout/stderr. */
export function parseQuickTunnelUrl(text: string): string | null {
  const patterns = [
    /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i,
    /https:\/\/[a-z0-9-]+\.cfargotunnel\.com/i,
  ];
  for (const re of patterns) {
    const m = text.match(re);
    if (m) return m[0];
  }
  return null;
}

/** First ingress hostname from a cloudflared config.yml (named tunnels). */
export function parseIngressHostnameFromConfig(yaml: string): string | null {
  const lines = yaml.split(/\r?\n/);
  for (const line of lines) {
    const m = line.match(/^\s*-\s*hostname:\s*(\S+)\s*$/i) ?? line.match(/^\s*hostname:\s*(\S+)\s*$/i);
    if (m?.[1] && m[1] !== 'localhost') return m[1];
  }
  return null;
}

export function defaultCloudflaredConfigPath(): string {
  return join(homedir(), '.cloudflared', 'config.yml');
}

export function resolveCloudflaredConfigPath(customPath: string): string | null {
  const trimmed = customPath.trim();
  if (trimmed) {
    return existsSync(trimmed) ? trimmed : null;
  }
  const def = defaultCloudflaredConfigPath();
  return existsSync(def) ? def : null;
}

export function readNamedTunnelPublicUrl(configPath: string): string | null {
  try {
    const yaml = readFileSync(configPath, 'utf-8');
    const host = parseIngressHostnameFromConfig(yaml);
    return host ? `https://${host}` : null;
  } catch {
    return null;
  }
}

export function buildCloudflaredArgs(options: {
  mode: 'quick' | 'named';
  localUrl: string;
  configPath?: string;
  tunnelName?: string;
}): string[] {
  if (options.mode === 'quick') {
    return ['tunnel', '--url', options.localUrl];
  }

  const args = ['tunnel'];
  const cfg = options.configPath?.trim();
  if (cfg) {
    args.push('--config', cfg);
  }
  args.push('run');
  const name = options.tunnelName?.trim();
  if (name) {
    args.push(name);
  }
  return args;
}
