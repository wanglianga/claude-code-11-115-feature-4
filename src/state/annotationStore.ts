/**
 * 注释离线阅读的状态层：目录/模拟器、准备范围、进度、配额、就绪章节、
 * 注释阅读路径（含环处理与来源锚点）。
 *
 * 与 readerStore 分开，避免把网络/缓存状态混进排版状态；面板与阅读器通过
 * 各自的 subscribe/getSnapshot 订阅。
 */

import * as db from '../db/database';
import { computeClosure } from '../annotations/closure';
import { verifyNoteBytes } from '../annotations/catalog';
import { utf8Encode } from '../annotations/sha256';
import { planFetch } from '../annotations/planner';
import { prepareChapter, removeChapter, type PrepareProgress } from '../annotations/preparer';
import {
  AnnotationSimulator,
  buildSimulatorSource,
  type SimulatorFaults,
} from '../annotations/simulator';
import {
  openNoteFromBody,
  openNoteInPath,
  makeNoteOrigin,
  OpenLog,
} from '../annotations/noteReader';
import {
  DEFAULT_ANNOTATION_CONFIG,
  type AnnotationConfig,
  type BookAnnotations,
  type ChapterNoteManifest,
  type ClosureResult,
  type FetchStrategy,
  type NoteFrame,
  type NoteId,
  type NoteOrigin,
  type OpenLogEntry,
  type PrepareOutcome,
  type ReadyChapterRecord,
  type RequestRecord,
  type Sha256,
  type SourceCatalog,
  type StoredNote,
  type TransferStats,
} from '../annotations/types';

/** 面板上展示的一次准备运行 */
export interface PrepareRun {
  chapterPara: number;
  chapterTitle: string;
  strategy: FetchStrategy;
  phase: PrepareProgress['phase'];
  requestIndex: number;
  requestTotal: number;
  outcome: PrepareOutcome | null;
  /** 展示给用户的可读消息 */
  message: string;
  /** 需要用户确认的容量块 */
  capacity: PrepareOutcome['capacity'] | null;
  /** 预演统计（请求发起前） */
  expected: TransferStats | null;
}

export interface NotePath {
  frames: NoteFrame[];
  /** 最近一次“遇到环”的提示 */
  cycle: { noteId: NoteId; frameIndex: number } | null;
  /** 最近一次失败原因 */
  error: string | null;
}

export interface AnnotationState {
  status: 'idle' | 'loading' | 'ready' | 'error';
  error: string | null;
  catalog: SourceCatalog | null;
  /** 可供切换的来源版本列表（模拟器） */
  sourceVersions: Array<{ version: string; catalog: SourceCatalog; label: string }>;
  /** 当前固定使用的来源版本（准备时固定，不随来源更新漂移） */
  pinnedVersion: string | null;
  book: BookAnnotations | null;
  config: AnnotationConfig;
  /** 配额占用（最终保留的去重字节） */
  usedBytes: number;
  /** 暂存区峰值（另列，不计配额） */
  stagingPeakBytes: number;
  readyChapters: ReadyChapterRecord[];
  /** 每章 manifest 的预演 */
  chapterPlans: Array<{
    manifest: ChapterNoteManifest;
    title: string;
    closure: ClosureResult;
    ready: ReadyChapterRecord | null;
    expectedSingle: TransferStats | null;
    expectedPackage: TransferStats | null;
  }>;
  run: PrepareRun | null;
  /** 请求记录（实际发生的请求） */
  lastRequests: PrepareOutcome['requests'];
  failures: PrepareOutcome['failures'];
  path: NotePath;
  openLog: OpenLogEntry[];
  offlineMode: boolean;
  /** 打开的离线注释内容缓存（sha → 文本），避免频繁读库 */
  noteTextCache: Record<Sha256, { text: string; refs: NoteId[]; byteLength: number }>;
  /** 当前注释路径所固定的目录版本（来自打开本次正文的那一章的就绪记录） */
  pathCatalogVersion: string | null;
  /** 最近一次在线瞬时取阅的请求记录（阅读界面显示实际请求） */
  lastTransientRequest: RequestRecord | null;
}

const emptyPath = (): NotePath => ({ frames: [], cycle: null, error: null });

export class AnnotationStore {
  private listeners = new Set<() => void>();
  private simulator: AnnotationSimulator | null = null;
  /** 各来源版本对应的模拟器数据源 */
  private sources = new Map<string, { catalog: SourceCatalog; sim: AnnotationSimulator; label: string }>();
  /** 模拟器真实等待开关：仅在浏览器 UI 中开启（每次 30ms 启动等待 + 每 100B 1ms） */
  realTime = false;
  private openLog = new OpenLog();
  /** 阅读路径使用的固定目录：优先本章就绪记录的目录，避免换版后引用指向新摘要 */
  private pathCatalog: SourceCatalog | null = null;
  private currentBookId = '';
  private currentBookEdition = '';
  private abort: AbortController | null = null;
  /** 由阅读器注入：段落号 → 章标题（用于展示准备范围） */
  titleResolver: (para: number) => string = (para) => `段落 ${para} 起`;

  state: AnnotationState = {
    status: 'idle',
    error: null,
    catalog: null,
    sourceVersions: [],
    pinnedVersion: null,
    book: null,
    config: DEFAULT_ANNOTATION_CONFIG,
    usedBytes: 0,
    stagingPeakBytes: 0,
    readyChapters: [],
    chapterPlans: [],
    run: null,
    lastRequests: [],
    failures: [],
    path: emptyPath(),
    openLog: [],
    offlineMode: false,
    noteTextCache: {},
    pathCatalogVersion: null,
    lastTransientRequest: null,
  };

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  getSnapshot = (): AnnotationState => this.state;

  private commit() {
    this.state = { ...this.state };
    this.listeners.forEach((fn) => fn());
  }

  // ---------------------------------------------------------- 初始化

  /**
   * 绑定到当前图书：读取图书清单的注释来源，载入本地模拟器两版数据。
   * 不接真实网站：来源数据来自 public/annotations/source-*.json。
   */
  async bindBook(bookId: string, bookEdition: string, manifest: BookAnnotations | undefined): Promise<void> {
    this.currentBookId = bookId;
    this.currentBookEdition = bookEdition;
    this.state.book = manifest ?? null;
    this.state.status = 'loading';
    this.commit();

    try {
      if (!manifest) {
        this.state.status = 'ready';
        this.state.chapterPlans = [];
        this.state.catalog = null;
        this.state.sourceVersions = [];
        this.commit();
        return;
      }

      if (this.sources.size === 0) {
        const [a, b] = await Promise.all([loadSource('/annotations/source-a.json'), loadSource('/annotations/source-b.json')]);
        for (const src of [a, b]) {
          // realTime=false：模拟时钟照算，但不真的等待（测试与快速预览）
          const sleep = this.realTime ? undefined : async () => {};
          const sim = new AnnotationSimulator(buildSimulatorSource(src.catalog, src.contents), sleep);
          this.sources.set(src.catalog.version, { catalog: src.catalog, sim, label: src.label });
        }
      }

      const cfg = (await db.getAnnotationConfig()) ?? DEFAULT_ANNOTATION_CONFIG;
      this.state.config = cfg;
      this.state.offlineMode = cfg.offlineMode;

      const versions = [...this.sources.entries()].map(([version, s]) => ({
        version,
        catalog: s.catalog,
        label: s.label,
      }));
      this.state.sourceVersions = versions;

      // 目录固定为当前版本（若已准备过章节，沿用其固定目录；否则取最新版）
      const ready = await db.listReadyChapters(bookId);
      const readyByPara = new Map(ready.map((r) => [r.chapterPara, r]));
      const pinnedFromReady = pickPinnedVersion(ready);
      const declared = manifest.sourceVersion
        ? this.sources.get(manifest.sourceVersion)?.catalog
        : undefined;
      const catalog =
        (pinnedFromReady ? this.sources.get(pinnedFromReady)?.catalog : undefined) ??
        declared ??
        versions[0].catalog;
      this.state.pinnedVersion = catalog.version;
      this.state.catalog = catalog;
      this.simulator = this.sources.get(catalog.version)?.sim ?? null;

      this.state.readyChapters = ready;
      this.state.usedBytes = await currentUsed();
      this.state.stagingPeakBytes = peakOf(ready);
      this.state.chapterPlans = this.buildPlans(manifest, readyByPara);
      this.state.status = 'ready';
      this.commit();
    } catch (e) {
      this.state.status = 'error';
      this.state.error = e instanceof Error ? e.message : String(e);
      this.commit();
    }
  }

  private buildPlans(manifest: BookAnnotations, readyByPara: Map<number, ReadyChapterRecord>) {
    const catalog = this.state.catalog;
    if (!catalog) return [];
    return manifest.chapters.map((ch) => {
      const closure = computeClosure({ catalog, noteIds: ch.noteIds });
      const single = planFetch(catalog, closure, 'single').expected;
      const pkg = planFetch(catalog, closure, 'package').expected;
      return {
        manifest: ch,
        title: this.titleResolver(ch.para),
        closure,
        ready: readyByPara.get(ch.para) ?? null,
        expectedSingle: single,
        expectedPackage: pkg,
      };
    });
  }

  // ---------------------------------------------------------- 策略 / 版本

  /** 打开面板时刷新配额与就绪清单（其他标签页/重启后保持一致） */
  async refresh(): Promise<void> {
    const ready = await db.listReadyChapters(this.currentBookId);
    this.state.readyChapters = ready;
    this.state.usedBytes = await currentUsed();
    this.state.stagingPeakBytes = peakOf(ready);
    this.state.openLog = this.openLog.list();
    if (this.state.book) {
      this.state.chapterPlans = this.buildPlans(this.state.book, new Map(ready.map((r) => [r.chapterPara, r])));
    }
    this.state.config = { ...this.state.config };
    this.commit();
  }

  setStrategy(strategy: FetchStrategy): void {
    this.state.config = { ...this.state.config, strategy };
    this.persistConfig();
    this.commit();
  }

  async setPinnedVersion(version: string): Promise<void> {
    const src = this.sources.get(version);
    if (!src || !this.state.book) return;
    this.state.pinnedVersion = version;
    this.state.catalog = src.catalog;
    this.simulator = src.sim;
    // 固定新目录后重新预演；已就绪章节保持其原版本不变（不混装）
    const ready = await db.listReadyChapters(this.currentBookId);
    this.state.readyChapters = ready;
    this.state.chapterPlans = this.buildPlans(this.state.book, new Map(ready.map((r) => [r.chapterPara, r])));
    this.commit();
  }

  setCapacity(bytes: number): void {
    this.state.config = { ...this.state.config, capacityBytes: Math.max(0, Math.floor(bytes)) };
    this.persistConfig();
    this.commit();
  }

  setOfflineMode(on: boolean): void {
    this.state.config = { ...this.state.config, offlineMode: on };
    this.state.offlineMode = on;
    this.persistConfig();
    this.commit();
  }

  private persistConfig() {
    void db.saveAnnotationConfig(this.state.config);
  }

  // ---------------------------------------------------------- 准备

  /** 预演：只算闭包与统计，不发请求 */
  previewChapter(chapterPara: number): { plan: ReturnType<typeof planFetch>; closure: ClosureResult } | null {
    const catalog = this.state.catalog;
    const planEntry = this.state.chapterPlans.find((p) => p.manifest.para === chapterPara);
    if (!catalog || !planEntry) return null;
    // 以当前固定目录重新求闭包（目录可能在测试/换版后被替换）
    const closure = computeClosure({ catalog, noteIds: planEntry.manifest.noteIds });
    return { plan: planFetch(catalog, closure, this.state.config.strategy), closure };
  }

  async prepareChapter(chapterPara: number, title: string, opts: {
    strategy?: FetchStrategy;
    faultsFor?: (index: number) => SimulatorFaults | undefined;
  } = {}): Promise<PrepareOutcome | null> {
    const catalog = this.state.catalog;
    const sim = this.simulator;
    const planEntry = this.state.chapterPlans.find((p) => p.manifest.para === chapterPara);
    if (!catalog || !sim || !planEntry) return null;
    const strategy = opts.strategy ?? this.state.config.strategy;

    const closure = computeClosure({ catalog, noteIds: planEntry.manifest.noteIds });
    const expected = planFetch(catalog, closure, strategy).expected;
    const existingReady = this.state.readyChapters.find((r) => r.chapterPara === chapterPara);
    const message =
      existingReady && existingReady.catalogVersion !== catalog.version
        ? `另开准备：${existingReady.catalogVersion} → ${catalog.version}（成功后才原子替换）`
        : '计算递归引用闭包…';
    this.state.run = {
      chapterPara,
      chapterTitle: title,
      strategy,
      phase: 'closure',
      requestIndex: 0,
      requestTotal: expected.requests,
      outcome: null,
      message,
      capacity: null,
      expected,
    };
    this.state.lastRequests = [];
    this.state.failures = [];
    this.commit();

    this.abort = new AbortController();
    const outcome = await prepareChapter(
      {
        bookId: this.currentBookId,
        bookEdition: this.currentBookEdition,
        chapterPara,
        chapterTitle: title,
        noteIds: planEntry.manifest.noteIds,
        catalog,
        strategy,
        capacityBytes: this.state.config.capacityBytes,
        simulator: sim,
        faultsFor: opts.faultsFor ? (i) => opts.faultsFor!(i) : undefined,
        signal: this.abort.signal,
        onProgress: (ev) => {
          const run = this.state.run;
          if (!run) return;
          run.phase = ev.phase;
          run.requestIndex = ev.requestIndex;
          run.requestTotal = ev.requestTotal;
          if (ev.request) this.state.lastRequests = [...this.state.lastRequests, ev.request];
          if (ev.message) run.message = ev.message;
          this.commit();
        },
      },
      dbDeps(),
    );

    this.abort = null;
    await this.refreshAfterPrepare();

    const run = this.state.run;
    if (run) {
      run.outcome = outcome;
      run.phase = outcome.status === 'ready' ? 'done' : outcome.status;
      run.capacity = outcome.capacity ?? null;
      run.message = describeOutcome(outcome);
    }
    this.state.failures = outcome.failures;
    this.commit();
    return outcome;
  }

  cancelPrepare(): void {
    this.abort?.abort();
  }

  /** 容量不足时用户确认移除给定章节后继续当前预演 */
  async confirmCapacityRemoval(chapters: number[]): Promise<void> {
    const run = this.state.run;
    for (const para of chapters) {
      await removeChapter(this.currentBookId, this.currentBookEdition, para);
    }
    await this.refreshAfterPrepare();
    if (run) {
      // 移除后自动重试本次准备，让用户直接看到容量是否已够
      const retry = await this.prepareChapter(run.chapterPara, run.chapterTitle);
      if (retry && retry.status === 'capacity') {
        this.state.run!.message =
          `已移除 ${chapters.length} 章，但仍容量不足：还差 ${retry.capacity?.shortfallBytes ?? '?'} 字节`;
      }
      this.commit();
    }
  }

  async removeReadyChapter(chapterPara: number): Promise<{ freedBytes: number }> {
    const res = await removeChapter(this.currentBookId, this.currentBookEdition, chapterPara);
    await this.refreshAfterPrepare();
    return { freedBytes: res.freedBytes };
  }

  /** 重试未完成的准备（沿用当前固定目录） */
  async retryChapter(chapterPara: number, title: string): Promise<PrepareOutcome | null> {
    return this.prepareChapter(chapterPara, title);
  }

  private async refreshAfterPrepare(): Promise<void> {
    if (!this.state.book) return;
    const ready = await db.listReadyChapters(this.currentBookId);
    this.state.readyChapters = ready;
    this.state.usedBytes = await currentUsed();
    this.state.stagingPeakBytes = peakOf(ready);
    this.state.chapterPlans = this.buildPlans(this.state.book, new Map(ready.map((r) => [r.chapterPara, r])));
  }

  // ---------------------------------------------------------- 注释阅读

  /** 从正文打开某章某段处的注释（正文锚点记录为 para/cp） */
  async openFromBody(noteId: NoteId, origin: { para: number; cp: number }): Promise<boolean> {
    // 找到包含本正文锚点的就绪章节，固定其目录（来源换版后也不混装）
    const ready = pickChapterForAnchor(this.state.readyChapters, origin.para);
    this.pathCatalog = ready?.catalog ?? this.state.catalog;
    this.state.pathCatalogVersion = this.pathCatalog?.version ?? null;
    const catalog = this.pathCatalog;
    if (!catalog) return false;
    const entry = catalog.entries.find((e) => e.noteId === noteId);
    if (!entry) {
      this.state.path = { frames: [], cycle: null, error: `目录中没有注号 ${noteId}` };
      this.commit();
      return false;
    }
    return this.openBySha(noteId, entry.sha256, { kind: 'body', para: origin.para, cp: origin.cp });
  }

  /** 从注释内部引用打开下一层 */
  async openRef(refIndex: number): Promise<boolean> {
    const path = this.state.path.frames;
    const cur = path[path.length - 1];
    if (!cur) return false;
    const refId = cur.refs[refIndex];
    if (!refId) return false;
    const catalog = this.pathCatalog ?? this.state.catalog;
    const entry = catalog?.entries.find((e) => e.noteId === refId);
    if (!entry) {
      this.state.path = { ...this.state.path, error: `目录中没有注号 ${refId}（引用链中断）` };
      this.commit();
      return false;
    }
    return this.openBySha(refId, entry.sha256, makeNoteOrigin(cur, refIndex), path);
  }

  private async openBySha(
    noteId: NoteId,
    sha256: Sha256,
    origin: NoteOrigin,
    basePath: NoteFrame[] = [],
  ): Promise<boolean> {
    // 本次打开期间可用的临时内容（在线瞬时取阅只放在内存里，不入离线缓存/配额）
    const localCache = new Map<Sha256, StoredNote>();
    const lookup = {
      bySha: async (sha: Sha256) => {
        const local = localCache.get(sha);
        if (local) return local;
        const cached = this.state.noteTextCache[sha];
        if (cached) {
          return {
            sha256: sha,
            text: cached.text,
            refs: cached.refs,
            byteLength: cached.byteLength,
          } as StoredNote;
        }
        return db.getNote(sha);
      },
    };

    // 先看缓存；离线模式未命中直接拒绝；在线模式走模拟器瞬时取阅（不入离线缓存/配额）
    let transient = false;
    let cached = await lookup.bySha(sha256).catch(() => undefined);
    if (!cached) {
      if (this.state.offlineMode) {
        this.state.path = {
          ...this.state.path,
          error: `离线模式下注释 ${noteId}（${sha256.slice(0, 12)}…）不在已保留内容中，不能打开`,
        };
        this.commit();
        return false;
      }
      const fetched = await this.fetchTransient(noteId, sha256);
      if (!fetched) {
        this.state.path = { ...this.state.path, error: `注释 ${noteId} 取阅失败：目录校验未通过或来源不可用` };
        this.commit();
        return false;
      }
      transient = true;
      localCache.set(sha256, fetched);
      cached = fetched;
    }

    let result;
    if (basePath.length === 0) {
      result = await openNoteFromBody(lookup, noteId, sha256, origin as { para: number; cp: number }, transient);
    } else {
      result = await openNoteInPath(lookup, basePath, { noteId, sha256 }, origin, transient);
    }

    if (!result.ok || !result.frame) {
      if (result.cycleAt !== undefined) {
        this.state.path = { ...this.state.path, cycle: { noteId, frameIndex: result.cycleAt }, error: null };
      } else {
        this.state.path = { ...this.state.path, error: result.reason ?? '无法打开注释' };
      }
      this.commit();
      return false;
    }

    if (!transient && cached) {
      this.state.noteTextCache[sha256] = {
        text: cached.text,
        refs: cached.refs,
        byteLength: utf8Length(cached.text),
      };
    }
    this.openLog.record(noteId, sha256, origin);
    this.state.openLog = this.openLog.list();
    if (basePath.length === 0) {
      this.state.path = { frames: [result.frame], cycle: null, error: null };
    } else {
      this.state.path = { frames: [...basePath, result.frame], cycle: null, error: null };
    }
    this.commit();
    return true;
  }

  /** 在线瞬时取阅：按摘要向本地模拟器请求单注并校验，不写入离线缓存 */
  private async fetchTransient(noteId: NoteId, sha256: Sha256): Promise<StoredNote | null> {
    const catalog = this.pathCatalog ?? this.state.catalog;
    const sim = catalog ? this.sources.get(catalog.version)?.sim ?? this.simulator : this.simulator;
    if (!sim || !catalog) return null;
    const entry = catalog.entries.find((e) => e.noteId === noteId && e.sha256 === sha256);
    if (!entry) return null;
    const resp = await sim.request({ kind: 'single', noteId, sha256 });
    this.state.lastTransientRequest = {
      kind: 'single',
      target: sha256,
      startMs: 0,
      endMs: resp.clockMs,
      startupMs: resp.startupMs,
      deliveryMs: resp.deliveryMs,
      controlFrames: resp.controlFrames,
      contentBytes: resp.contentBytes,
      ok: resp.ok,
      error: resp.error,
    };
    if (!resp.ok) return null;
    const d = resp.delivered.find((x) => x.sha256 === sha256 && x.complete);
    if (!d) return null;
    const v = verifyNoteBytes(entry, d.bytes);
    if (!v.ok) return null;
    return {
      sha256,
      byteLength: d.bytes.length,
      bytes: d.bytes.buffer.slice(d.bytes.byteOffset, d.bytes.byteOffset + d.bytes.byteLength) as ArrayBuffer,
      text: v.text,
      refs: v.refs,
      noteIds: [noteId],
      catalogVersions: [catalog.version],
      addedAt: Date.now(),
    };
  }

  /** 返回上一帧；栈空则关闭阅读路径 */
  back(): void {
    const frames = this.state.path.frames.slice(0, -1);
    this.state.path = { frames, cycle: null, error: null };
    if (frames.length === 0) {
      this.pathCatalog = null;
      this.state.pathCatalogVersion = null;
    }
    this.commit();
  }

  closePath(): void {
    this.state.path = emptyPath();
    this.pathCatalog = null;
    this.state.pathCatalogVersion = null;
    this.commit();
  }

  /** 当前阅读路径上某内容是否已在路径中（UI 提示） */
  frameIndexInPath(sha: Sha256): number {
    return this.state.path.frames.findIndex((f) => f.sha256 === sha);
  }

  /** 按注号查当前目录中的摘要 */
  shaForNote(noteId: NoteId): Sha256 | undefined {
    return (this.pathCatalog ?? this.state.catalog)?.entries.find((e) => e.noteId === noteId)?.sha256;
  }

  /** 引用目标若已在路径中，返回其帧号；否则 -1 */
  cycleIndexForRef(noteId: NoteId): number {
    const sha = this.shaForNote(noteId);
    return sha ? this.frameIndexInPath(sha) : -1;
  }

  /** 离线时是否还能打开某注（判断缓存） */
  async isOpenable(sha: Sha256): Promise<boolean> {
    const n = await db.getNote(sha);
    return !!n;
  }
}

// ---------------------------------------------------------- 辅助

async function loadSource(path: string): Promise<{
  catalog: SourceCatalog;
  contents: Array<{ sha256: Sha256; text: string }>;
  label: string;
}> {
  const res = await fetch(path);
  if (!res.ok) throw new Error(`载入注释源失败：${path}（${res.status}）`);
  const json = (await res.json()) as {
    catalog: SourceCatalog;
    contents: Array<{ sha256: Sha256; text: string }>;
  };
  const label =
    path.includes('source-a') ? `本地模拟源 A（${json.catalog.version}）` : `本地模拟源 B（${json.catalog.version}）`;
  return { catalog: json.catalog, contents: json.contents, label };
}

async function currentUsed(): Promise<number> {
  const notes = await db.listNotes();
  return notes.reduce((s, n) => s + n.byteLength, 0);
}

function utf8Length(text: string): number {
  return utf8Encode(text).length;
}

function peakOf(chapters: ReadyChapterRecord[]): number {
  let peak = 0;
  for (const c of chapters) for (const p of c.stagingPeaks ?? []) peak = Math.max(peak, p.peakBytes);
  return peak;
}

/** 正文锚点落在哪一章（按章首段落号取不大于锚点的最大者） */
export function pickChapterForAnchor(
  chapters: ReadyChapterRecord[],
  para: number,
): ReadyChapterRecord | null {
  const sorted = [...chapters].sort((a, b) => a.chapterPara - b.chapterPara);
  let found: ReadyChapterRecord | null = null;
  for (const r of sorted) {
    if (r.chapterPara <= para) found = r;
    else break;
  }
  return found;
}

function pickPinnedVersion(chapters: ReadyChapterRecord[]): string | null {
  if (chapters.length === 0) return null;
  // 取最近准备的章节的目录版本，保证继续沿原版；不同版的章节并列时提示用户选择
  return chapters[chapters.length - 1].catalogVersion;
}

function describeOutcome(o: PrepareOutcome): string {
  if (o.status === 'ready') {
    return `离线就绪：${o.stats.neededBytes} 字节；${o.stats.requests} 次请求，内容 ${o.stats.contentBytes} 字节，控制 ${o.stats.controlFrames} 次`;
  }
  if (o.status === 'capacity') {
    const c = o.capacity;
    return c
      ? `容量不足：需新增 ${c.neededBytes} 字节，已用 ${c.usedBytes}/${c.capacityBytes}，还差 ${c.shortfallBytes}`
      : '容量不足';
  }
  if (o.status === 'cancelled') return `已取消；保留已验证内容 ${o.retainedBytes} 字节供重试，本章未就绪`;
  return `失败：${o.failures[0]?.reason ?? '未知原因'}；保留已验证内容 ${o.retainedBytes} 字节`;
}

function dbDeps() {
  return {
    commitReadyChapter: db.commitReadyChapter,
    saveNote: db.saveNote,
    listNotes: db.listNotes,
    listReadyChapters: db.listReadyChapters,
    deleteNotes: db.deleteNotes,
    getReadyChapter: db.getReadyChapter,
    replaceReadyChapter: db.replaceReadyChapter,
  };
}

export const annotationStore = new AnnotationStore();
