import { test, expect } from '@playwright/test';

/**
 * Real-browser production build performance & memory benchmark.
 * Runs in GitHub Actions (Chromium) against `dist/` served under BASE_PATH.
 *
 * Measures exact 5-stage pipeline using app-emitted `window.__lextractPerfLog`
 * keyed by unique `requestId` (`data-lookup-id`) — never uses `waitForTimeout(540)`
 * as a timer start and never mistakes a stale card for a fresh lookup.
 *
 * NOTE: Desktop Chromium in GitHub Actions is NOT equivalent to a physical
 * mid-range smartphone. Results are logged transparently as JSON.
 */

interface PerfTraceEvent {
  phase: 'longPressFired' | 'workerSend' | 'workerExec' | 'workerReceive' | 'reactRenderDone';
  requestId: number;
  ts: number;
  durationMs?: number;
  workerStartMs?: number;
  workerEndMs?: number;
  query?: string;
  lookupType?: string;
}

interface LookupSample {
  word: string;
  expectedHeadword: string;
  requestId: number;
  isCold: boolean;
  totalMs: number;
  fireToSendMs: number;
  ipcAndWorkerMs: number;
  workerExecMs: number;
  receiveToRenderMs: number;
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  if (lo === hi) return Number(sorted[lo].toFixed(2));
  const interp = sorted[lo] + (sorted[hi] - sorted[lo]) * (rank - lo);
  return Number(interp.toFixed(2));
}

function summarize(values: number[]) {
  if (values.length === 0) {
    return { count: 0, min: 0, p50: 0, p95: 0, p99: 0, max: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  return {
    count: sorted.length,
    min: Number(sorted[0].toFixed(2)),
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: Number(sorted[sorted.length - 1].toFixed(2)),
  };
}

test('production build browser performance: 5-stage long-press-to-render (p50/p95/p99), cold/warm, scroll & heap', async ({ page }) => {
  test.setTimeout(240_000);

  await page.addInitScript(() => {
    const win = window as unknown as {
      __longTasks: Array<{ duration: number; startTime: number }>;
      __lextractPerfLog: PerfTraceEvent[];
    };
    win.__longTasks = [];
    win.__lextractPerfLog = [];
    try {
      const obs = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          win.__longTasks.push({
            duration: entry.duration,
            startTime: entry.startTime,
          });
        }
      });
      obs.observe({ type: 'longtask', buffered: true });
    } catch {
      // Unsupported browser
    }
  });

  const tNavStart = Date.now();
  await page.goto('./');
  await expect(page.getByText('Lextract')).toBeVisible({ timeout: 25_000 });
  const startupMs = Date.now() - tNavStart;

  // Import a ~150KB long TXT document with varied words and idioms
  const sentenceTemplates = [
    'She took advantage of the morning breeze and carefully examined the unexpected outcome across every department.',
    'Although the project remained complex, engineers decided to carry out another thorough review before sunrise.',
    'Researchers pointed out a remarkable pattern hidden inside the historical archive during their evening discussion.',
  ];
  const longParagraphs = Array.from(
    { length: 420 },
    (_, i) => `Paragraph ${i + 1}: ${sentenceTemplates[i % sentenceTemplates.length]}`
  ).join('\n\n');
  expect(longParagraphs.length).toBeGreaterThan(50_000);

  await page.getByTestId('txt-file-input').setInputFiles({
    name: 'perf-long.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from(longParagraphs, 'utf-8'),
  });
  await expect(page.getByText('perf-long', { exact: true }).first()).toBeVisible({ timeout: 15_000 });
  await page.getByText('perf-long', { exact: true }).first().click();
  await expect(page.getByTestId('reader-scroll')).toBeVisible();

  const measureLongPress = async (
    word: string,
    expectedHeadword: string,
    occurrenceIndex: number,
    isCold: boolean
  ): Promise<LookupSample> => {
    const prevCount = await page.evaluate(
      () => (window as unknown as { __lextractPerfLog: PerfTraceEvent[] }).__lextractPerfLog.length
    );
    const prevLookupId = Number(
      (await page.getByTestId('dict-scroll').getAttribute('data-lookup-id')) ?? '0'
    );

    const pt = await page.evaluate(
      ({ target, occ }) => {
        const container = document.querySelector('[data-testid="reader-scroll"]')!;
        const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
        let seen = 0;
        let node: Node | null;
        while ((node = walker.nextNode())) {
          const text = node.textContent ?? '';
          let from = 0;
          while (true) {
            const idx = text.indexOf(target, from);
            if (idx === -1) break;
            if (seen === occ) {
              node.parentElement?.scrollIntoView({ block: 'center', behavior: 'instant' as ScrollBehavior });
              const r = document.createRange();
              r.setStart(node, idx);
              r.setEnd(node, idx + target.length);
              const rect = r.getClientRects()[0];
              if (rect && rect.width > 1 && rect.height > 1) {
                return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
              }
            }
            seen++;
            from = idx + target.length;
          }
        }
        return null;
      },
      { target: word, occ: occurrenceIndex }
    );
    if (!pt) throw new Error(`Word not found for perf test: "${word}" (occ=${occurrenceIndex})`);

    await page.mouse.move(pt.x, pt.y);
    await page.mouse.down();

    // Wait specifically until the app fires `longPressFired` (never rely on waitForTimeout(540)!)
    const firedEv = await page.waitForFunction(
      (startIdx) => {
        const log = (window as unknown as { __lextractPerfLog: PerfTraceEvent[] }).__lextractPerfLog;
        for (let i = startIdx; i < log.length; i++) {
          if (log[i].phase === 'longPressFired') return log[i];
        }
        return null;
      },
      prevCount,
      { timeout: 5_000 }
    );
    const firedVal = await firedEv.jsonValue();
    if (!firedVal) {
      throw new Error(`longPressFired event payload was null for "${word}"`);
    }
    const reqId = firedVal.requestId;
    await page.mouse.up();

    expect(reqId).toBeGreaterThan(prevLookupId);

    // Wait strictly for THIS requestId to finish rendering inside React + rAF
    await expect(page.locator(`[data-testid="dict-scroll"][data-lookup-id="${reqId}"]`)).toBeVisible({
      timeout: 20_000,
    });
    await expect(
      page.locator(`[data-testid="dict-entry-card"][data-headword="${expectedHeadword}"]`)
    ).toBeVisible({ timeout: 20_000 });

    await page.waitForFunction(
      ({ startIdx, id }) => {
        const log = (window as unknown as { __lextractPerfLog: PerfTraceEvent[] }).__lextractPerfLog;
        for (let i = startIdx; i < log.length; i++) {
          if (log[i].requestId === id && log[i].phase === 'reactRenderDone') return true;
        }
        return false;
      },
      { startIdx: prevCount, id: reqId },
      { timeout: 10_000 }
    );

    const events = await page.evaluate(
      ({ startIdx, id }) => {
        const log = (window as unknown as { __lextractPerfLog: PerfTraceEvent[] }).__lextractPerfLog;
        return log.slice(startIdx).filter((e) => e.requestId === id);
      },
      { startIdx: prevCount, id: reqId }
    );

    const byPhase = new Map<PerfTraceEvent['phase'], PerfTraceEvent>();
    for (const ev of events) {
      byPhase.set(ev.phase, ev);
    }
    const fired = byPhase.get('longPressFired');
    const send = byPhase.get('workerSend');
    const exec = byPhase.get('workerExec');
    const recv = byPhase.get('workerReceive');
    const render = byPhase.get('reactRenderDone');
    if (!fired || !send || !recv || !render) {
      throw new Error(
        `Missing perf trace phases for reqId=${reqId} (${word}): got [${events.map((e) => e.phase).join(', ')}]`
      );
    }

    return {
      word,
      expectedHeadword,
      requestId: reqId,
      isCold,
      totalMs: Number((render.ts - fired.ts).toFixed(2)),
      fireToSendMs: Number((send.ts - fired.ts).toFixed(2)),
      ipcAndWorkerMs: Number((recv.ts - send.ts).toFixed(2)),
      workerExecMs: Number((exec?.durationMs ?? 0).toFixed(2)),
      receiveToRenderMs: Number((render.ts - recv.ts).toFixed(2)),
    };
  };

  // 1 cold lookup (initial Worker + snapshot + shard load)
  const coldSample = await measureLongPress('morning', 'morning', 0, true);

  // 28 warm lookups across repeated words, distinct words, and idioms
  const warmPlan: Array<[string, string, number]> = [
    ['morning', 'morning', 0],
    ['breeze', 'breeze', 0],
    ['carefully', 'carefully', 0],
    ['examined', 'examine', 0],
    ['unexpected', 'unexpected', 0],
    ['outcome', 'outcome', 0],
    ['department', 'department', 0],
    ['advantage', 'take advantage of', 0],
    ['project', 'project', 0],
    ['remained', 'remain', 0],
    ['complex', 'complex', 0],
    ['engineers', 'engineer', 0],
    ['decided', 'decide', 0],
    ['thorough', 'thorough', 0],
    ['review', 'review', 0],
    ['sunrise', 'sunrise', 0],
    ['Researchers', 'researcher', 0],
    ['remarkable', 'remarkable', 0],
    ['pattern', 'pattern', 0],
    ['hidden', 'hide', 0],
    ['historical', 'historical', 0],
    ['archive', 'archive', 0],
    ['evening', 'evening', 0],
    ['discussion', 'discussion', 0],
    ['morning', 'morning', 1],
    ['breeze', 'breeze', 1],
    ['advantage', 'take advantage of', 1],
    ['outcome', 'outcome', 1],
  ];

  const warmSamples: LookupSample[] = [];
  for (const [word, expected, occ] of warmPlan) {
    warmSamples.push(await measureLongPress(word, expected, occ, false));
  }

  // Scroll responsiveness on long document
  const scrollMetrics = await page.evaluate(async () => {
    const scroller = document.querySelector('[data-testid="reader-scroll"]') as HTMLElement;
    const frameTimes: number[] = [];
    let last = performance.now();
    for (let i = 1; i <= 20; i++) {
      scroller.scrollTop = i * 500;
      scroller.dispatchEvent(new Event('scroll'));
      await new Promise((r) => requestAnimationFrame(r));
      const now = performance.now();
      frameTimes.push(now - last);
      last = now;
    }
    const avgFrame = frameTimes.reduce((a, b) => a + b, 0) / frameTimes.length;
    return {
      avgFrameMs: Number(avgFrame.toFixed(2)),
      p95FrameMs: Number(
        [...frameTimes].sort((a, b) => a - b)[Math.min(frameTimes.length - 1, Math.floor(frameTimes.length * 0.95))].toFixed(2)
      ),
      maxFrameMs: Number(Math.max(...frameTimes).toFixed(2)),
    };
  });

  const perfExtras = await page.evaluate(() => {
    const lt = (window as unknown as { __longTasks?: Array<{ duration: number }> }).__longTasks ?? [];
    const mem = (performance as Performance & { memory?: { usedJSHeapSize: number; totalJSHeapSize: number } }).memory;
    return {
      longTaskCount: lt.length,
      maxLongTaskMs: lt.length ? Number(Math.max(...lt.map((x) => x.duration)).toFixed(2)) : 0,
      jsHeapUsedMB: mem ? Number((mem.usedJSHeapSize / 1024 / 1024).toFixed(2)) : null,
      jsHeapTotalMB: mem ? Number((mem.totalJSHeapSize / 1024 / 1024).toFixed(2)) : null,
    };
  });

  const warmTotals = warmSamples.map((s) => s.totalMs);
  const warmFireToSend = warmSamples.map((s) => s.fireToSendMs);
  const warmIpcWorker = warmSamples.map((s) => s.ipcAndWorkerMs);
  const warmWorkerExec = warmSamples.map((s) => s.workerExecMs);
  const warmRecvToRender = warmSamples.map((s) => s.receiveToRenderMs);

  const report = {
    environment: 'chromium-desktop-ci (NOT physical mid-range smartphone)',
    startupMs,
    coldLookup: coldSample,
    warmLookupSummary: {
      totalLongPressToRenderMs: summarize(warmTotals),
      fireToWorkerSendMs: summarize(warmFireToSend),
      workerIpcRoundTripMs: summarize(warmIpcWorker),
      workerExecMs: summarize(warmWorkerExec),
      receiveToReactRenderMs: summarize(warmRecvToRender),
      targetUnder100msP50: percentile(warmTotals, 50) <= 100,
      targetUnder100msP95: percentile(warmTotals, 95) <= 100,
    },
    scrollMetrics,
    ...perfExtras,
  };

  console.log('[Browser Perf]', JSON.stringify(report, null, 2));

  // Hard correctness assertions (missing the 100ms perf target alone does NOT block deploy per spec)
  expect(startupMs).toBeGreaterThan(0);
  expect(coldSample.totalMs).toBeGreaterThan(0);
  expect(warmSamples.length).toBe(warmPlan.length);
  expect(warmTotals.every((v) => Number.isFinite(v) && v >= 0)).toBe(true);
});
