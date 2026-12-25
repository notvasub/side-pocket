/** @vitest-environment jsdom */
import { afterEach, describe, expect, it } from 'vitest';
import { tapControl } from '../../web/src/lib/tapFeedback.js';

afterEach(() => { document.body.replaceChildren(); });

describe('Pocket tap feedback targets', () => {
  it('chooses only the innermost eligible control, including sheet portals', () => {
    document.body.innerHTML = '<div class="sheet-root"><label class="new-session-model" for="radio"><span id="caption">Model</span><input id="radio" type="radio"></label><button id="extra"><span id="icon"></span></button></div>';
    const get = (id: string) => document.getElementById(id)!;
    expect(tapControl(get('icon'), true)).toBe(get('extra'));
    expect(tapControl(get('caption'), false)).toBe(get('caption').closest('label'));
    expect(tapControl(get('caption'), true)).toBeNull();
    expect(tapControl(get('radio'), true)).toBe(get('caption').closest('label'));
  });

  it('excludes native text/range controls, external links, hidden or disabled controls and clicks outside Pocket', () => {
    document.body.innerHTML = '<button id="outside"></button><main class="app"><fieldset disabled><button id="disabled"></button></fieldset><div hidden><button id="hidden"></button></div><button id="busy" aria-busy="true"></button><a id="external" href="https://example.invalid"></a><input id="range" type="range"><textarea id="editor"></textarea><label class="suspension-option"><span id="option"></span><input type="checkbox" disabled></label></main>';
    for (const id of ['outside', 'disabled', 'hidden', 'busy', 'external', 'range', 'editor', 'option']) {
      expect(tapControl(document.getElementById(id), false), id).toBeNull();
    }
  });
});
