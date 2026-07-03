import * as vscode from 'vscode';
import { ChildProcess, spawn } from 'child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync } from 'fs';
import { join } from 'path';
import { EventEmitter } from 'events';
import type { ServerManager } from './server-manager.js';
import type { UnifiedOutputChannel } from './output-channel.js';
import {
  buildCloudflaredArgs,
  parseQuickTunnelUrl,
  readNamedTunnelPublicUrl,
  resolveCloudflaredConfigPath,
} from './cloudflare-utils.js';

const SHUTDOWN_TIMEOUT_MS = 3000;
const START_COOLDOWN_MS = 2000;
const SHARED_STATE_FILE = 'cloudflare-tunnel.json';

export type TunnelState = 'stopped' | 'starting' | 'running' | 'error';

export interface TunnelSharedState {
  url: string | null;
  state: TunnelState;
  mode: string;
  error?: string;
  updatedAt: number;
  ownerWindow?: string;
}

export class TunnelManager extends EventEmitter {
  private context: vscode.ExtensionContext;
  private outputChannel: UnifiedOutputChannel;
  private serverManager: ServerManager;
  private child: ChildProcess | null = null;
  private _state: TunnelState = 'stopped';
  private _publicUrl: string | null = null;
  private _lastError: string | null = null;
  private _logBuffer = '';
  private _startPending = false;
  private _cloudflaredVersion: string | null = null;
  private readonly windowName: string;
  private readonly sharedStatePath: string;

  constructor(
    context: vscode.ExtensionContext,
    outputChannel: UnifiedOutputChannel,
    serverManager: ServerManager,
  ) {
    super();
    this.context = context;
    this.outputChannel = outputChannel;
    this.serverManager = serverManager;
    this.windowName = vscode.workspace.name
      ?? vscode.workspace.workspaceFolders?.[0]?.name
      ?? 'unknown';
    this.sharedStatePath = join(context.globalStorageUri.fsPath, SHARED_STATE_FILE);
  }

  get state(): TunnelState {
    return this._state;
  }

  get publicUrl(): string | null {
    return this._publicUrl ?? this.readSharedState()?.url ?? null;
  }

  get lastError(): string | null {
    return this._lastError;
  }

  get cloudflaredVersion(): string | null {
    return this._cloudflaredVersion;
  }

  isEnabled(): boolean {
    return vscode.workspace.getConfiguration('cursorRemote').get<boolean>('cloudflare.enabled', false);
  }

  validatePrerequisites(): { ok: true } | { ok: false; reason: string } {
    if (!this.isEnabled()) {
      return { ok: false, reason: 'Cloudflare tunnel is disabled.' };
    }
    const password = vscode.workspace.getConfiguration('cursorRemote').get<string>('webappPassword', '').trim();
    if (!password) {
      return { ok: false, reason: 'Web client password is required before enabling a Cloudflare tunnel.' };
    }
    if (this.serverManager.serverState === 'stopped') {
      return { ok: false, reason: 'Start the relay server first.' };
    }
    if (!this.serverManager.isOwner) {
      return { ok: false, reason: 'Tunnel is managed by the server owner window.' };
    }
    return { ok: true };
  }

  async checkCloudflaredInstalled(): Promise<boolean> {
    const binary = this.getBinaryPath();
    try {
      const version = await new Promise<string>((resolve, reject) => {
        const proc = spawn(binary, ['--version'], { stdio: ['ignore', 'pipe', 'pipe'], shell: process.platform === 'win32' });
        let out = '';
        proc.stdout?.on('data', (d: Buffer) => { out += d.toString(); });
        proc.stderr?.on('data', (d: Buffer) => { out += d.toString(); });
        proc.on('error', reject);
        proc.on('close', (code) => {
          if (code === 0 || out.trim()) resolve(out.trim());
          else reject(new Error(`cloudflared --version exited ${code}`));
        });
      });
      this._cloudflaredVersion = version.split('\n')[0]?.trim() ?? version;
      return true;
    } catch {
      this._cloudflaredVersion = null;
      return false;
    }
  }

  /** Called when server health poll succeeds — start tunnel once server is reachable. */
  async onServerHealthy(): Promise<void> {
    if (!this.isEnabled()) return;
    if (!this.serverManager.isOwner) {
      this.syncFromSharedState();
      return;
    }
    if (this._state === 'running' && this.child) return;
    if (this._startPending) return;
    await this.startIfNeeded();
  }

  onServerStopped(): void {
    void this.stop().then(() => {
      if (!this.serverManager.isOwner) {
        this.syncFromSharedState();
      }
    });
  }

  async reload(): Promise<void> {
    await this.stop();
    if (this.serverManager.serverState !== 'stopped') {
      await this.startIfNeeded();
    }
  }

  async startIfNeeded(): Promise<void> {
    const check = this.validatePrerequisites();
    if (!check.ok) {
      this.setState('error', null, check.reason);
      return;
    }

    if (!(await this.checkCloudflaredInstalled())) {
      const binary = this.getBinaryPath();
      this.setState('error', null, `cloudflared not found (${binary}). Install it and ensure it is on PATH.`);
      return;
    }

    const mode = this.getMode();
    if (mode === 'named') {
      const cfg = resolveCloudflaredConfigPath(
        vscode.workspace.getConfiguration('cursorRemote').get<string>('cloudflare.configPath', ''),
      );
      if (!cfg) {
        this.setState(
          'error',
          null,
          'Named tunnel mode requires a cloudflared config.yml (default: %USERPROFILE%\\.cloudflared\\config.yml on Windows). Log in with: cloudflared tunnel login',
        );
        return;
      }
    }

    if (this.child) return;

    this._startPending = true;
    this.setState('starting', null, null);

    const port = vscode.workspace.getConfiguration('cursorRemote').get<number>('serverPort', 3000);
    const localUrl = `http://127.0.0.1:${port}`;
    const configPath = resolveCloudflaredConfigPath(
      vscode.workspace.getConfiguration('cursorRemote').get<string>('cloudflare.configPath', ''),
    ) ?? undefined;
    const tunnelName = vscode.workspace.getConfiguration('cursorRemote').get<string>('cloudflare.tunnelName', '');

    const args = buildCloudflaredArgs({
      mode,
      localUrl,
      configPath,
      tunnelName,
    });

    const binary = this.getBinaryPath();
    this.outputChannel.info(`[${this.windowName}] Starting Cloudflare tunnel: ${binary} ${args.join(' ')}`);

    if (mode === 'named' && configPath) {
      const namedUrl = readNamedTunnelPublicUrl(configPath);
      if (namedUrl) {
        this._publicUrl = namedUrl;
      }
    }

    this._logBuffer = '';
    this.child = spawn(binary, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: process.platform === 'win32',
      env: process.env,
    });

    this.child.stdout?.on('data', (data: Buffer) => this.handleOutput(data.toString()));
    this.child.stderr?.on('data', (data: Buffer) => this.handleOutput(data.toString()));

    this.child.on('exit', (code, signal) => {
      this.outputChannel.info(`[${this.windowName}] Cloudflare tunnel exited (code=${code}, signal=${signal})`);
      this.child = null;
      this._startPending = false;
      if (this._state === 'running') {
        this.setState('stopped', null, null);
      } else if (this._state === 'starting') {
        this.setState('error', null, this._lastError ?? 'Cloudflare tunnel exited before becoming ready.');
      }
    });

    this.child.on('error', (err) => {
      this._startPending = false;
      this.child = null;
      this.setState('error', null, err.message);
    });

    setTimeout(() => {
      this._startPending = false;
      if (this._state === 'starting' && mode === 'named' && this._publicUrl) {
        this.setState('running', this._publicUrl, null);
      }
    }, START_COOLDOWN_MS);
  }

  async stop(): Promise<void> {
    this._startPending = false;
    if (!this.child) {
      if (this._state !== 'stopped') {
        this.setState('stopped', null, null);
      }
      return;
    }

    const child = this.child;
    this.child = null;

    return new Promise<void>((resolve) => {
      const forceKill = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        resolve();
      }, SHUTDOWN_TIMEOUT_MS);

      child.once('exit', () => {
        clearTimeout(forceKill);
        resolve();
      });

      try {
        child.kill('SIGTERM');
      } catch {
        clearTimeout(forceKill);
        resolve();
      }
    }).then(() => {
      this.setState('stopped', null, null);
    });
  }

  async openPublicUrl(): Promise<void> {
    const url = this.publicUrl;
    if (!url) {
      vscode.window.showWarningMessage('Cloudflare tunnel URL is not available yet.');
      return;
    }
    await vscode.env.openExternal(vscode.Uri.parse(url));
  }

  async copyPublicUrl(): Promise<void> {
    const url = this.publicUrl;
    if (!url) {
      vscode.window.showWarningMessage('Cloudflare tunnel URL is not available yet.');
      return;
    }
    await vscode.env.clipboard.writeText(url);
    vscode.window.showInformationMessage('Cloudflare tunnel URL copied to clipboard.');
  }

  dispose(): void {
    void this.stop();
  }

  getStatusSnapshot(): {
    enabled: boolean;
    mode: string;
    state: TunnelState;
    url: string | null;
    error: string | null;
    cloudflaredVersion: string | null;
    isOwner: boolean;
  } {
    return {
      enabled: this.isEnabled(),
      mode: this.getMode(),
      state: this._state,
      url: this.publicUrl,
      error: this._lastError,
      cloudflaredVersion: this._cloudflaredVersion,
      isOwner: this.serverManager.isOwner,
    };
  }

  private getMode(): 'quick' | 'named' {
    const mode = vscode.workspace.getConfiguration('cursorRemote').get<string>('cloudflare.mode', 'quick');
    return mode === 'named' ? 'named' : 'quick';
  }

  private getBinaryPath(): string {
    return vscode.workspace.getConfiguration('cursorRemote').get<string>('cloudflare.binaryPath', 'cloudflared').trim() || 'cloudflared';
  }

  private handleOutput(chunk: string): void {
    for (const line of chunk.split('\n')) {
      const trimmed = line.trim();
      if (trimmed) {
        this.outputChannel.info(`[cloudflared] ${trimmed}`);
      }
    }

    this._logBuffer += chunk;
    if (this._logBuffer.length > 32_000) {
      this._logBuffer = this._logBuffer.slice(-32_000);
    }

    const quickUrl = parseQuickTunnelUrl(this._logBuffer);
    if (quickUrl && quickUrl !== this._publicUrl) {
      this.setState('running', quickUrl, null);
      return;
    }

    if (this.getMode() === 'named' && /Registered tunnel connection/i.test(chunk)) {
      if (this._publicUrl) {
        this.setState('running', this._publicUrl, null);
      } else {
        this.setState('running', null, null);
      }
    }
  }

  private setState(state: TunnelState, url: string | null, error: string | null): void {
    this._state = state;
    if (url !== null) this._publicUrl = url;
    if (state === 'stopped') {
      this._publicUrl = null;
      this._lastError = null;
    } else if (error) {
      this._lastError = error;
    } else if (state === 'running') {
      this._lastError = null;
    }

    if (this.serverManager.isOwner) {
      this.writeSharedState({
        url: this._publicUrl,
        state: this._state,
        mode: this.getMode(),
        error: this._lastError ?? undefined,
        updatedAt: Date.now(),
        ownerWindow: this.windowName,
      });
    }

    this.emit('stateChanged', this.getStatusSnapshot());
  }

  private writeSharedState(state: TunnelSharedState): void {
    try {
      const dir = this.context.globalStorageUri.fsPath;
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      writeFileSync(this.sharedStatePath, JSON.stringify(state, null, 2), 'utf-8');
    } catch (err) {
      this.outputChannel.warn(`[${this.windowName}] Could not write tunnel state: ${err instanceof Error ? err.message : err}`);
    }
  }

  private readSharedState(): TunnelSharedState | null {
    try {
      if (!existsSync(this.sharedStatePath)) return null;
      return JSON.parse(readFileSync(this.sharedStatePath, 'utf-8')) as TunnelSharedState;
    } catch {
      return null;
    }
  }

  private syncFromSharedState(): void {
    const shared = this.readSharedState();
    if (!shared) {
      this._state = 'stopped';
      this._publicUrl = null;
      return;
    }
    this._state = shared.state;
    this._publicUrl = shared.url;
    this._lastError = shared.error ?? null;
    this.emit('stateChanged', this.getStatusSnapshot());
  }

  clearSharedState(): void {
    try {
      if (existsSync(this.sharedStatePath)) unlinkSync(this.sharedStatePath);
    } catch { /* ignore */ }
  }
}
