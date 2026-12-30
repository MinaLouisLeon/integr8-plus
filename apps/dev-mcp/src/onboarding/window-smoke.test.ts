import { afterEach, describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Chrome, currentHost, findBrowser } from '@integr8/forms-ai/tools';
import { newProgress } from './progress.js';
import { OnboardingSession } from './session.js';
import { type OnboardingWindowServer, startOnboardingWindow } from './window.js';

/**
 * Go live's confirmation in a real browser: its button works only once the
 * short name is typed. Skipped when no Chrome, Edge or Chromium is found.
 */

const browser = findBrowser(currentHost());
let server: OnboardingWindowServer | undefined;
afterEach(async () => {
  await server?.close();
});

describe.skipIf(browser === undefined)('the Go live confirmation in a real browser', () => {
  it('confirms only when the short name is typed', async () => {
    const session = new OnboardingSession(newProgress('nile-co'));
    session.startEditing();
    session.preview.phase = 'demo';
    session.preview.companyName = 'Nile Co';
    server = await startOnboardingWindow(session);
    const waiting = session.confirmGoLive(
      {
        ending: true,
        records: { customers: 3, work_orders: 5 },
        files: 2,
        people: [{ name: 'Mona', email: 'mona@nile.example', role: 'owner' }],
      },
      30_000,
    );
    const chrome = await Chrome.launch(browser?.path ?? '', { timeoutMs: 30_000 });
    try {
      const tab = await chrome.newPage({ javaScript: true, blockNetwork: false });
      await tab.open(server.url);
      const button = "document.querySelector('.go-live button.primary')";
      for (let tries = 0; tries < 100; tries += 1) {
        if (await tab.evaluate<boolean>(`${button} !== null`)) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(await tab.evaluate<string>("document.querySelector('.go-live').textContent")).toMatch(
        /Customers3Jobs5Files2.*mona@nile\.example/u,
      );
      expect(await tab.evaluate<string>('document.activeElement.id')).toBe('go-live-slug');
      const type = (value: string) =>
        tab.evaluate(`(() => {
          const box = document.getElementById('go-live-slug');
          box.value = ${JSON.stringify(value)};
          box.dispatchEvent(new Event('input', { bubbles: true }));
          return true;
        })()`);
      expect(await tab.evaluate<boolean>(`${button}.disabled`)).toBe(true);
      await type('nile');
      expect(await tab.evaluate<boolean>(`${button}.disabled`)).toBe(true);
      await type('nile-co');
      expect(await tab.evaluate<boolean>(`${button}.disabled`)).toBe(false);
      const out = process.env.GO_LIVE_SHOT;
      if (out !== undefined) {
        const shot = (await tab.send('Page.captureScreenshot', {})) as { data: string };
        writeFileSync(join(out, 'go-live.png'), Buffer.from(shot.data, 'base64'));
      }
      await tab.evaluate(`${button}.click()`);
      expect(await waiting).toBe('confirmed');
    } finally {
      await chrome.close();
    }
  }, 60_000);
});
