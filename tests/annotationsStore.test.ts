// @vitest-environment jsdom
/**
 * 注释离线准备的集成验证（jsdom + fake-indexeddb）：
 * 两章共用注、取消后重试、坏包成员、缺引用、源换版、容量不足、重启一致性。
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import 'fake-indexeddb/auto';
import { AnnotationStore } from '../src/state/annotationStore';
import * as db from '../src/db/database';
import { buildSampleWorld, SAMPLE_VERSION, SAMPLE_VERSION_B } from '../src/annotations/sample';
import { sha256Hex, utf8Encode } from '../src/annotations/sha256';

const A = buildSampleWorld(SAMPLE_VERSION);
const B = buildSampleWorld(SAMPLE_VERSION_B);

function sourcePayload(w: ReturnType<typeof buildSampleWorld>) {
  return {
    catalog: w.catalog,
    contents: w.catalog.entries.map((e) => ({ sha256: e.sha256, text: w.contentBySha.get(e.sha256)! })),
  };
}

beforeAll(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const payload = String(url).includes('source-b') ? sourcePayload(B) : sourcePayload(A);
      return { ok: true, status: 200, json: async () => payload };
    }),
  );
});

const manifest = {
  sourceId: 'local-notes-demo',
  sourceVersion: '2026-11-a',
  chapters: [
    { para: 3, noteIds: ['n1'] },
    { para: 7, noteIds: ['n5', 'n1'] },
    { para: 12, noteIds: ['n5'] },
    { para: 20, noteIds: ['n10'] },
  ],
};

async function freshStore(capacity = 700, realTime = false): Promise<AnnotationStore> {
  const s = new AnnotationStore();
  s.titleResolver = (para) => `第 ${para} 段落章`;
  // realTime 须在 bindBook 前设置（它决定模拟器是否真的按模拟时钟等待）
  s.realTime = realTime;
  await s.bindBook('demo-shan-hai', 'v1', manifest);
  s.setCapacity(capacity);
  return s;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeEach(async () => {
  await db.clearAnnotationData();
  await db.saveAnnotationConfig({ id: 'annotation', capacityBytes: 700, offlineMode: false, strategy: 'single' });
});

describe('注释离线准备', () => {
  it('首章闭包 4 条；逐注 400 字节 124ms，整包 1000 字节 40ms', async () => {
    const s = await freshStore();
    const plan = s.state.chapterPlans.find((p) => p.manifest.para === 3)!;
    expect(plan.closure.nodes).toHaveLength(4);
    expect(plan.expectedSingle).toMatchObject({ contentBytes: 400, clockMs: 124, controlFrames: 4 });
    expect(plan.expectedPackage).toMatchObject({ contentBytes: 1000, clockMs: 40, controlFrames: 11 });

    s.setStrategy('single');
    const out = await s.prepareChapter(3, '第一章');
    expect(out!.status).toBe('ready');
    expect(out!.stats).toMatchObject({ requests: 4, contentBytes: 400, controlFrames: 4, clockMs: 124 });
    expect(out!.stats.startupMs).toBe(120);
    expect(out!.stats.deliveryMs).toBe(4);
    expect(s.state.usedBytes).toBe(400);
  });

  it('闭包只需 1 条：逐注 31ms/100B，整包 40ms/1000B（无关 900B）', async () => {
    const s = await freshStore();
    const plan = s.state.chapterPlans.find((p) => p.manifest.para === 12)!; // 引 n5
    expect(plan.closure.nodes).toHaveLength(1);
    expect(plan.expectedSingle).toMatchObject({ clockMs: 31, contentBytes: 100, unusedBytes: 0 });
    expect(plan.expectedPackage).toMatchObject({ clockMs: 40, contentBytes: 1000, unusedBytes: 900 });

    s.setStrategy('package');
    const out = await s.prepareChapter(12, '第三章');
    expect(out!.status).toBe('ready');
    // 整包下载 1000 字节，但配额只写入闭包需要的 100 字节
    expect(out!.stats.contentBytes).toBe(1000);
    expect(s.state.usedBytes).toBe(100);
    expect(s.state.stagingPeakBytes).toBe(1000);
    // 暂存峰值/无关字节另列
    expect(out!.stagingPeaks[0]).toMatchObject({ peakBytes: 1000, unusedBytes: 900 });
  });

  it('两章共用注：删除一章只释放它的引用计数', async () => {
    const s = await freshStore();
    expect((await s.prepareChapter(3, '第一章'))!.status).toBe('ready'); // n1..n4
    expect((await s.prepareChapter(7, '第二章'))!.status).toBe('ready'); // n5 + n1..n4
    expect(s.state.usedBytes).toBe(500);
    expect(await db.listNotes()).toHaveLength(5);

    const r1 = await s.removeReadyChapter(3);
    expect(r1.freedBytes).toBe(0); // n1..n4 仍被第二章需要
    expect(s.state.usedBytes).toBe(500);
    expect(await db.listNotes()).toHaveLength(5);
    const refs = await db.listRefCounts();
    expect(refs.find((r) => r.sha256 === A.shaOf.get('n1'))!.count).toBe(1);

    const r2 = await s.removeReadyChapter(7);
    expect(r2.freedBytes).toBe(500);
    expect(await db.listNotes()).toHaveLength(0);
  });

  it('取消后重试：保留已验证内容但章节未就绪，重试成功', async () => {
    // 真实模拟时钟（每次 30ms 启动 + 传输）便于在请求进行中取消
    const s = await freshStore(700, true);
    const promise = s.prepareChapter(3, '第一章');
    // 等前两笔请求完成后取消（每笔 31ms）
    await sleep(80);
    s.cancelPrepare();
    const out = await promise;
    expect(out!.status).toBe('cancelled');
    expect(s.state.readyChapters).toHaveLength(0);
    const kept = await db.listNotes();
    expect(kept.length).toBeGreaterThan(0); // 已验证内容保留
    expect(out!.retainedBytes).toBe(kept.reduce((s, n) => s + n.byteLength, 0));

    const retry = await s.prepareChapter(3, '第一章');
    expect(retry!.status).toBe('ready');
    expect(s.state.usedBytes).toBe(400);
  });

  it('坏包成员：整包策略下所需成员摘要不符 ⇒ 失败且不登记就绪', async () => {
    const s = await freshStore();
    s.setStrategy('package');
    const n2 = A.catalog.entries.find((e) => e.noteId === 'n2')!;
    const out = await s.prepareChapter(3, '第一章', { faultsFor: () => ({ corruptSha: n2.sha256 }) });
    expect(out!.status).toBe('failed');
    expect(out!.failures.some((f) => f.reason.includes('hash') || f.reason.includes('摘要'))).toBe(true);
    expect(s.state.readyChapters).toHaveLength(0);
  });

  it('整包中用不到的坏成员也必须校验：包不可信 ⇒ 失败（且不入配额）', async () => {
    const s = await freshStore();
    s.setStrategy('package');
    const n7 = A.catalog.entries.find((e) => e.noteId === 'n7')!;
    const out = await s.prepareChapter(3, '第一章', { faultsFor: () => ({ corruptSha: n7.sha256 }) });
    expect(out!.status).toBe('failed');
    expect(out!.failures.some((f) => f.noteId === 'n7' && f.reason.includes('用不到'))).toBe(true);
    expect(s.state.readyChapters).toHaveLength(0);
    // 保留字节只算已验证内容（不含坏成员与无关成员）
    expect(out!.retainedBytes).toBe(400);
    // 闭包内 4 条已验证内容仍保留，n7 不入库、不占配额
    const notes = await db.listNotes();
    expect(notes.map((n) => n.sha256)).not.toContain(n7.sha256);
    expect(notes).toHaveLength(4);
    expect(s.state.usedBytes).toBe(400);
  });

  it('缺引用：缺目录项列出引用链，不把环当缺失', async () => {
    const s = await freshStore();
    // 从目录中移除 n3
    const cat = structuredClone(s.state.catalog!);
    cat.entries = cat.entries.filter((e) => e.noteId !== 'n3');
    s.state.catalog = cat;
    s.state.pinnedVersion = cat.version;
    const plan = s.previewChapter(3);
    expect(plan!.closure.missing).toEqual([{ noteId: 'n3', chain: ['n1', 'n2', 'n3'] }]);
    // 环 n4→n1 不算缺失
    expect(plan!.closure.missing.some((m) => m.noteId === 'n1')).toBe(false);

    const out = await s.prepareChapter(3, '第一章');
    expect(out!.status).toBe('failed');
    expect(out!.failures.some((f) => f.chain.join('>') === 'n1>n2>n3')).toBe(true);
    expect(s.state.readyChapters).toHaveLength(0);
  });

  it('源换版：沿原版继续不漂移；另开准备原子替换、不混装新旧摘要', async () => {
    const s = await freshStore();
    expect((await s.prepareChapter(3, '第一章'))!.status).toBe('ready');
    const oldN3 = A.shaOf.get('n3')!;
    const recA = (await db.listReadyChapters('demo-shan-hai'))[0];
    expect(recA.catalogVersion).toBe(SAMPLE_VERSION);
    // 未显式切版：目录仍是 A 的 n3
    expect(s.state.catalog!.entries.find((e) => e.noteId === 'n3')!.sha256).toBe(oldN3);

    // 显式另开准备：切到 B 版并重备
    await s.setPinnedVersion(SAMPLE_VERSION_B);
    expect(s.state.catalog!.entries.find((e) => e.noteId === 'n3')!.sha256).toBe(B.shaOf.get('n3'));
    const out = await s.prepareChapter(3, '第一章');
    expect(out!.status).toBe('ready');
    const recB = (await db.listReadyChapters('demo-shan-hai'))[0];
    expect(recB.catalogVersion).toBe(SAMPLE_VERSION_B);
    expect(recB.shas).not.toContain(oldN3);
    // 旧 n3 不再被引用，应被清理；新 n3 在
    expect(await db.getNote(oldN3)).toBeUndefined();
    expect(await db.getNote(B.shaOf.get('n3')!)).toBeTruthy();
  });

  it('容量不足：先展示所需空间与可移除章节，确认前不破坏已有章节', async () => {
    const s = await freshStore(450);
    expect((await s.prepareChapter(3, '第一章'))!.status).toBe('ready'); // 400B
    // 第四章只需 n10（100B）：总 500B > 450；第一章 n1..n4 不被其闭包需要，可移除
    const out = await s.prepareChapter(20, '第四章');
    expect(out!.status).toBe('capacity');
    expect(out!.capacity).toMatchObject({ neededBytes: 100, usedBytes: 400, capacityBytes: 450, shortfallBytes: 50 });
    expect(out!.capacity!.removable.map((r) => r.chapterPara)).toEqual([3]);
    expect(out!.capacity!.removable[0].freedBytes).toBe(400);
    // 确认前：已有章节仍就绪、内容仍在
    expect(s.state.readyChapters).toHaveLength(1);
    expect(await db.listNotes()).toHaveLength(4);

    // 用户确认移除第一章：释放后自动重试，本次准备就绪
    await s.confirmCapacityRemoval([3]);
    expect(s.state.readyChapters.map((r) => r.chapterPara)).toEqual([20]);
    expect(s.state.usedBytes).toBe(100);
    expect(await db.listNotes()).toHaveLength(1);
    expect(s.state.run!.outcome?.status).toBe('ready');
  });

  it('同版重复准备：引用计数不翻倍，内容与配额不变', async () => {
    const s = await freshStore();
    await s.prepareChapter(3, '第一章');
    expect(s.state.usedBytes).toBe(400);
    await s.prepareChapter(3, '第一章');
    expect(s.state.usedBytes).toBe(400);
    expect(await db.listNotes()).toHaveLength(4);
    const refs = await db.listRefCounts();
    for (const r of refs) expect(r.count).toBe(1);
  });

  it('源更新但未另开准备：已就绪章节继续沿原版打开（摘要不漂移）', async () => {
    const s = await freshStore();
    await s.prepareChapter(3, '第一章');
    const rec = (await db.listReadyChapters('demo-shan-hai'))[0];
    expect(rec.catalogVersion).toBe(SAMPLE_VERSION);
    // 即使切换当前目录到 B 版，就绪记录的目录仍是 A 版，打开时用记录中的目录
    await s.setPinnedVersion(SAMPLE_VERSION_B);
    expect(await s.openFromBody('n1', { para: 4, cp: 0 })).toBe(true);
    expect(s.state.pathCatalogVersion).toBe(SAMPLE_VERSION);
    // n3 用的是 A 版摘要
    expect(s.state.path.frames[0].sha256).toBe(A.shaOf.get('n1'));
    expect(await s.openRef(0)).toBe(true); // n2
    expect(await s.openRef(0)).toBe(true); // n3 (A 版)
    expect(s.state.path.frames[2].sha256).toBe(A.shaOf.get('n3'));
  });

  it('重启后：离线清单、缓存占用、可打开的注释逐项一致', async () => {
    const s1 = await freshStore();
    await s1.prepareChapter(3, '第一章');
    await s1.prepareChapter(7, '第二章');
    const used = s1.state.usedBytes;
    const openable = await Promise.all(
      A.catalog.entries.map(async (e) => (await s1.isOpenable(e.sha256)) ? e.noteId : null),
    );
    s1.setOfflineMode(true);

    const s2 = new AnnotationStore();
    s2.titleResolver = (para) => `第 ${para} 段落章`;
    await s2.bindBook('demo-shan-hai', 'v1', manifest);
    expect(s2.state.usedBytes).toBe(used);
    expect(s2.state.readyChapters.map((r) => r.chapterPara)).toEqual([3, 7]);
    const openable2 = await Promise.all(
      A.catalog.entries.map(async (e) => (await s2.isOpenable(e.sha256)) ? e.noteId : null),
    );
    expect(openable2.filter(Boolean)).toEqual(openable.filter(Boolean));
    expect(s2.state.offlineMode).toBe(true);
    expect(s2.state.readyChapters[0].stats).toMatchObject(s1.state.readyChapters[0].stats);
  });
});

describe('注释阅读路径', () => {
  it('同注从正文与从别的注进入，各自记录来源锚点；环不无限开层', async () => {
    const s = await freshStore();
    await s.prepareChapter(3, '第一章');
    // 从正文锚点打开 n1
    expect(await s.openFromBody('n1', { para: 4, cp: 7 })).toBe(true);
    expect(s.state.path.frames[0].origin).toEqual({ kind: 'body', para: 4, cp: 7 });
    // n1 → n2 → n3 → n4
    expect(await s.openRef(0)).toBe(true);
    expect(await s.openRef(0)).toBe(true);
    expect(await s.openRef(0)).toBe(true);
    expect(s.state.path.frames.map((f) => f.noteId)).toEqual(['n1', 'n2', 'n3', 'n4']);
    // n4 引用 n1：已在路径第 0 层，不开新层
    expect(await s.openRef(0)).toBe(false);
    expect(s.state.path.cycle).toEqual({ noteId: 'n1', frameIndex: 0 });
    expect(s.state.path.frames).toHaveLength(4);

    // 另一路：从正文再开 n1，来源锚点不同
    s.closePath();
    expect(await s.openFromBody('n1', { para: 9, cp: 2 })).toBe(true);
    const log = s.state.openLog.filter((e) => e.noteId === 'n1');
    expect(log).toHaveLength(2);
    expect(log[0].origin).toEqual({ kind: 'body', para: 4, cp: 7 });
    expect(log[1].origin).toEqual({ kind: 'body', para: 9, cp: 2 });
    // 返回一层回到正文来源
    s.back();
    expect(s.state.path.frames).toHaveLength(0);
  });

  it('离线模式只打开已保留内容；在线瞬时取阅不入配额', async () => {
    const s = await freshStore();
    await s.prepareChapter(3, '第一章'); // 只保留 n1..n4
    s.setOfflineMode(true);
    expect(await s.openFromBody('n10', { para: 20, cp: 0 })).toBe(false);
    expect(s.state.path.error).toContain('离线模式');

    s.setOfflineMode(false);
    expect(await s.openFromBody('n10', { para: 20, cp: 0 })).toBe(true);
    expect(s.state.path.frames[0].transient).toBe(true);
    // 瞬时取阅不写入配额
    expect(s.state.usedBytes).toBe(400);
  });
});

describe('SHA-256 与字节长度配合', () => {
  it('100 字节样例摘要稳定', () => {
    const text = A.contentBySha.get(A.shaOf.get('n1')!)!;
    expect(utf8Encode(text).length).toBe(100);
    expect(sha256Hex(utf8Encode(text))).toBe(A.shaOf.get('n1'));
  });
});
