// @vitest-environment jsdom
/**
 * UI 冒烟：真实 React 组件 + 两个 store（jsdom + fake-indexeddb）。
 * 覆盖：打开注释面板 → 准备首章 → 正文入口芯片 → 打开并追读到环 → 返回。
 */
import 'fake-indexeddb/auto';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import App from '../src/App';
import { store } from '../src/state/readerStore';
import { annotationStore } from '../src/state/annotationStore';
import * as db from '../src/db/database';
import { buildBookWithAnnotations } from './fixtures';
import { buildSampleWorld, SAMPLE_VERSION } from '../src/annotations/sample';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const world = buildSampleWorld(SAMPLE_VERSION);

beforeAll(() => {
  const book = buildBookWithAnnotations();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const u = String(url);
      if (u.includes('sample-book')) return { ok: true, json: async () => book };
      if (u.includes('source-b')) {
        return {
          ok: true,
          json: async () => ({
            catalog: world.catalog,
            contents: world.catalog.entries.map((e) => ({ sha256: e.sha256, text: world.contentBySha.get(e.sha256)! })),
          }),
        };
      }
      if (u.includes('source-a')) {
        return {
          ok: true,
          json: async () => ({
            catalog: world.catalog,
            contents: world.catalog.entries.map((e) => ({ sha256: e.sha256, text: world.contentBySha.get(e.sha256)! })),
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    }),
  );
  // jsdom 没有 ResizeObserver
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => setTimeout(() => fn(0), 0) as unknown as number);
  vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));
});

beforeEach(async () => {
  await db.clearAnnotationData();
  await db.saveAnnotationConfig({ id: 'annotation', capacityBytes: 700, offlineMode: false, strategy: 'single' });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => boolean, what: string, ms = 8000) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`超时：${what}`);
    await sleep(20);
  }
};

describe('UI 冒烟', () => {
  it('准备首章、从正文打开注并追读到环', async () => {
    await act(async () => {
      await store.init();
    });
    await until(() => annotationStore.state.status === 'ready' && annotationStore.state.chapterPlans.length > 0, '注释源载入');

    const container = document.createElement('div');
    document.body.appendChild(container);
    let root: Root;
    await act(async () => {
      root = createRoot(container);
      root.render(<App />);
    });
    await until(() => !!container.querySelector('.topbar'), '应用渲染');

    // 打开注释面板
    const annoBtn = [...container.querySelectorAll('.top-actions button')].find((b) => b.textContent === '注释')!;
    await act(async () => {
      annoBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await until(() => !!container.querySelector('.anno-chapters'), '注释面板');

    // 准备首章
    const firstPrepare = container.querySelector<HTMLButtonElement>('.anno-chapter .anno-actions button.primary')!;
    await act(async () => {
      firstPrepare.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await sleep(50);
    });
    await until(() => annotationStore.state.readyChapters.length === 1, '首章就绪', 10000);
    expect(container.querySelector('.anno-chapter .tag.ok')).toBeTruthy();
    // 面板展示实际请求表与统计
    await until(() => !!container.querySelector('table.anno-table'), '请求表');
    const tableText = container.querySelector('table.anno-table')!.textContent ?? '';
    expect(tableText).toContain('成功');

    // 跳到本章，出现正文入口芯片
    const jumpBtn = [...container.querySelectorAll('.anno-chapter .anno-actions button')].find(
      (b) => b.textContent === '跳到本章',
    ) as HTMLButtonElement;
    await act(async () => {
      jumpBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await sleep(50);
    });
    await until(() => !!container.querySelector('.note-strip .note-chip'), '注释入口芯片');
    const chip = container.querySelector<HTMLButtonElement>('.note-strip .note-chip')!;
    expect(chip.disabled).toBe(false);

    // 打开 n1，追读 n1→n2→n3→n4，再点 n1 遇环
    await act(async () => {
      chip.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await sleep(80);
    });
    await until(() => annotationStore.state.path.frames.length === 1, '打开 n1');
    expect(container.querySelector('.note-window')!.textContent).toContain('本次来源锚点');

    for (let i = 0; i < 3; i++) {
      const refBtn = container.querySelector<HTMLButtonElement>('.note-refs .note-ref');
      expect(refBtn).toBeTruthy();
      await act(async () => {
        refBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await sleep(60);
      });
    }
    expect(annotationStore.state.path.frames.map((f) => f.noteId)).toEqual(['n1', 'n2', 'n3', 'n4']);

    const cycleBtn = container.querySelector<HTMLButtonElement>('.note-refs .note-ref')!;
    await act(async () => {
      cycleBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await sleep(60);
    });
    expect(annotationStore.state.path.cycle).toEqual({ noteId: 'n1', frameIndex: 0 });
    await until(() => !!container.querySelector('.note-cycle'), '环提示');
    expect(container.querySelector('.note-cycle')!.textContent).toContain('第 1 层');

    root!.unmount();
    container.remove();
  }, 30000);
});
