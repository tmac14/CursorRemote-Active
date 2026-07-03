import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseQuickTunnelUrl,
  parseIngressHostnameFromConfig,
  buildCloudflaredArgs,
} from '../extension/src/cloudflare-utils.js';

describe('parseQuickTunnelUrl', () => {
  it('extracts trycloudflare URL from cloudflared log', () => {
    const log = 'INF |  https://abc-def-123.trycloudflare.com  |  Your quick Tunnel has been created!';
    assert.equal(parseQuickTunnelUrl(log), 'https://abc-def-123.trycloudflare.com');
  });

  it('returns null when no URL present', () => {
    assert.equal(parseQuickTunnelUrl('connecting...'), null);
  });
});

describe('parseIngressHostnameFromConfig', () => {
  it('reads first hostname from ingress block', () => {
    const yaml = `
tunnel: my-tunnel
ingress:
  - hostname: remote.example.com
    service: http://localhost:3000
  - service: http_status:404
`;
    assert.equal(parseIngressHostnameFromConfig(yaml), 'remote.example.com');
  });
});

describe('buildCloudflaredArgs', () => {
  it('builds quick tunnel args', () => {
    assert.deepEqual(
      buildCloudflaredArgs({ mode: 'quick', localUrl: 'http://127.0.0.1:3000' }),
      ['tunnel', '--url', 'http://127.0.0.1:3000'],
    );
  });

  it('builds named tunnel args using host config', () => {
    assert.deepEqual(
      buildCloudflaredArgs({
        mode: 'named',
        localUrl: 'http://127.0.0.1:3000',
        configPath: 'C:\\Users\\me\\.cloudflared\\config.yml',
        tunnelName: 'my-tunnel',
      }),
      ['tunnel', '--config', 'C:\\Users\\me\\.cloudflared\\config.yml', 'run', 'my-tunnel'],
    );
  });

  it('builds named tunnel args without optional fields', () => {
    assert.deepEqual(
      buildCloudflaredArgs({ mode: 'named', localUrl: 'http://127.0.0.1:3000' }),
      ['tunnel', 'run'],
    );
  });
});
