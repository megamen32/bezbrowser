import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The stand-in does what the real ones do: a top-layer element whose shadow root holds the frame.
export function suggestionExtension(t, mode) {
  const directory = mkdtempSync(join(tmpdir(), 'bezbrowser-suggestions-' + mode + '-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'suggestions', version: '1',
    content_scripts: [{ matches: ['<all_urls>'], js: ['content.js'], run_at: 'document_start' }],
    web_accessible_resources: [{ resources: ['list.html'], matches: ['<all_urls>'] }] }));
  writeFileSync(join(directory, 'list.html'), '<!doctype html><p>suggestions</p>');
  writeFileSync(join(directory, 'content.js'), `addEventListener('focusin', event => {
    if (event.target.localName !== 'input') return;
    const host = document.createElement('div'); host.popover = 'manual'; document.body.append(host);
    const frame = document.createElement('iframe'); frame.src = chrome.runtime.getURL('list.html');
    host.attachShadow({ mode: '${mode}' }).append(frame); host.showPopover();
    document.documentElement.dataset.shown = Number(document.documentElement.dataset.shown ?? 0) + 1;
  }, true);`);
  return directory;
}
