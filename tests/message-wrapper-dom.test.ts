import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import {
  MESSAGE_WRAPPER_SELECTOR,
  readMessageIndexAttr,
  filterOutermostMessageWrappers,
  truncateTelegramCallbackAnswer,
  TELEGRAM_CALLBACK_ANSWER_MAX_LEN,
} from '../src/server/message-wrapper-dom.js';
import { resolveActionSelectorPath } from '../src/server/transports/telegram/commands.js';

describe('readMessageIndexAttr', () => {
  it('reads data-message-index when present', () => {
    assert.equal(readMessageIndexAttr({ getAttribute: () => '42' }), 42);
  });

  it('falls back to data-flat-index for legacy DOM', () => {
    const el = {
      getAttribute: (name: string) => (name === 'data-flat-index' ? '7' : null),
    };
    assert.equal(readMessageIndexAttr(el), 7);
  });

  it('prefers data-message-index over data-flat-index', () => {
    const el = {
      getAttribute: (name: string) => {
        if (name === 'data-message-index') return '10';
        if (name === 'data-flat-index') return '3';
        return null;
      },
    };
    assert.equal(readMessageIndexAttr(el), 10);
  });
});

describe('filterOutermostMessageWrappers', () => {
  it('drops nested wrappers when both match the selector', () => {
    const dom = new JSDOM(`
      <div id="root">
        <div data-message-index="0">
          <div data-message-index="0">inner</div>
        </div>
        <div data-message-index="1">solo</div>
      </div>
    `);
    const root = dom.window.document.getElementById('root')!;
    const all = Array.from(root.querySelectorAll(MESSAGE_WRAPPER_SELECTOR)) as Element[];
    const outer = filterOutermostMessageWrappers(all);
    assert.equal(outer.length, 2);
    assert.equal(outer[0].getAttribute('data-message-index'), '0');
    assert.equal(outer[1].getAttribute('data-message-index'), '1');
  });

  it('finds messages in virtualized Cursor DOM without data-flat-index', () => {
    const dom = new JSDOM(`
      <div class="composer-messages-container">
        <div class="virtualized-composer-messages-row">
          <div class="composer-rendered-message" data-message-index="0" data-message-role="human" data-message-kind="human">
            <span class="aislash-editor-input-readonly">Hello</span>
          </div>
        </div>
        <div class="virtualized-composer-messages-row">
          <div class="composer-rendered-message" data-message-index="1" data-message-role="ai" data-message-kind="assistant">
            <div class="markdown-root">Hi there</div>
          </div>
        </div>
      </div>
    `);
    const container = dom.window.document.querySelector('.composer-messages-container')!;
    const all = Array.from(container.querySelectorAll(MESSAGE_WRAPPER_SELECTOR)) as Element[];
    const wrappers = filterOutermostMessageWrappers(all);
    assert.equal(wrappers.length, 2);
    assert.equal(readMessageIndexAttr(wrappers[0]), 0);
    assert.equal(readMessageIndexAttr(wrappers[1]), 1);
    assert.equal(container.querySelectorAll('[data-flat-index]').length, 0);
  });
});

describe('truncateTelegramCallbackAnswer', () => {
  it('passes through short strings', () => {
    assert.equal(truncateTelegramCallbackAnswer('Approved'), 'Approved');
  });

  it('truncates long error strings for Telegram callback limit', () => {
    const long = 'Error: Element not found: ' + 'div#workbench.parts.auxiliarybar > '.repeat(20);
    const out = truncateTelegramCallbackAnswer(long);
    assert.ok(out.length <= TELEGRAM_CALLBACK_ANSWER_MAX_LEN);
    assert.ok(out.endsWith('\u2026'));
  });
});

describe('resolveActionSelectorPath', () => {
  it('prefers stable selector over hashed buildSelectorPath', () => {
    const fragile = 'div#workbench.parts.auxiliarybar > div:nth-of-type(99) > button';
    const sel = resolveActionSelectorPath('run', 'abc123', () => fragile);
    assert.ok(sel);
    assert.ok(sel.includes('ui-shell-tool-call__run-btn'));
    assert.ok(!sel.includes('workbench.parts.auxiliarybar'));
  });

  it('falls back to hash when no stable selector exists', () => {
    const fragile = 'button.custom-action-xyz';
    const sel = resolveActionSelectorPath('dif', 'hash1', () => fragile);
    assert.equal(sel, fragile);
  });
});
