/**
 * IndexedDB 持久化：books / positions / bookmarks / settings。
 * 不依赖第三方库，直接封装原生 API。
 *
 * 注意：页码、行号等布局派生值一律不入库；
 * 入库的位置只有（稳定段落号, 码点偏移）。
 */

import type { BookJson, Bookmark, Position, ReaderSettings } from '../types';
import type {
  AnnotationConfig,
  ReadyChapterRecord,
  RefCountRecord,
  StoredNote,
} from '../annotations/types';

const DB_NAME = 'ebook-reader';
const DB_VERSION = 2;

export const DEFAULT_SETTINGS: ReaderSettings = {
  id: 'global',
  fontSize: 18,
  lineHeight: 1.6,
  fontFamily: 'system-ui, "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif',
};

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('books')) {
        db.createObjectStore('books', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('positions')) {
        db.createObjectStore('positions', { keyPath: 'bookId' });
      }
      if (!db.objectStoreNames.contains('bookmarks')) {
        const s = db.createObjectStore('bookmarks', { keyPath: 'id' });
        s.createIndex('byBook', 'bookId', { unique: false });
      }
      if (!db.objectStoreNames.contains('settings')) {
        db.createObjectStore('settings', { keyPath: 'id' });
      }
      // 关联注释离线阅读：缓存内容 / 就绪章节 / 引用计数 / 配置
      if (!db.objectStoreNames.contains('noteCache')) {
        db.createObjectStore('noteCache', { keyPath: 'sha256' });
      }
      if (!db.objectStoreNames.contains('readyChapters')) {
        db.createObjectStore('readyChapters', { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains('refCounts')) {
        db.createObjectStore('refCounts', { keyPath: 'sha256' });
      }
      if (!db.objectStoreNames.contains('annotationConfig')) {
        db.createObjectStore('annotationConfig', { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB 打开失败'));
  });
  return dbPromise;
}

function tx<T>(store: string, mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const t = db.transaction(store, mode);
        const req = run(t.objectStore(store));
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error ?? new Error('IndexedDB 操作失败'));
      }),
  );
}

// ---------------------------------------------------------------- books

export async function saveBook(book: BookJson): Promise<void> {
  await tx('books', 'readwrite', (s) => s.put(book));
}

export async function getBook(id: string): Promise<BookJson | undefined> {
  return tx('books', 'readonly', (s) => s.get(id)) as Promise<BookJson | undefined>;
}

export async function listBooks(): Promise<BookJson[]> {
  return (await tx('books', 'readonly', (s) => s.getAll())) as BookJson[];
}

// ---------------------------------------------------------------- positions

export async function savePosition(pos: Position): Promise<void> {
  await tx('positions', 'readwrite', (s) => s.put(pos));
}

export async function getPosition(bookId: string): Promise<Position | undefined> {
  return tx('positions', 'readonly', (s) => s.get(bookId)) as Promise<Position | undefined>;
}

// ---------------------------------------------------------------- bookmarks

export async function saveBookmark(bm: Bookmark): Promise<void> {
  await tx('bookmarks', 'readwrite', (s) => s.put(bm));
}

export async function deleteBookmark(id: string): Promise<void> {
  await tx('bookmarks', 'readwrite', (s) => s.delete(id));
}

export async function listBookmarks(bookId: string): Promise<Bookmark[]> {
  const all = (await tx('bookmarks', 'readonly', (s) => s.getAll())) as Bookmark[];
  return all.filter((b) => b.bookId === bookId).sort((a, b) => a.createdAt - b.createdAt);
}

// ---------------------------------------------------------------- 注释离线缓存

/**
 * 原子登记一个就绪章节：在同一事务里写入章节清单与引用计数，
 * 全部写入成功才返回；任何一步失败整批回滚（不出现“章节在但计数不对”）。
 */
export async function commitReadyChapter(record: ReadyChapterRecord, shas: string[]): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const t = db.transaction(['readyChapters', 'refCounts'], 'readwrite');
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error ?? new Error('登记就绪章节失败'));
    t.onabort = () => reject(t.error ?? new Error('登记就绪章节被中止'));
    t.objectStore('readyChapters').put(record);
    const refs = t.objectStore('refCounts');
    for (const sha of shas) {
      const get = refs.get(sha);
      get.onsuccess = () => {
        const prev = get.result as RefCountRecord | undefined;
        refs.put({ sha256: sha, count: (prev?.count ?? 0) + 1 });
      };
    }
  });
}

/** 原子删除一个就绪章节并递减引用计数，返回不再被引用的摘要（可清理） */
export async function removeReadyChapter(key: string): Promise<{ freedShas: string[]; chapter: ReadyChapterRecord | null }> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction(['readyChapters', 'refCounts'], 'readwrite');
    const chapters = t.objectStore('readyChapters');
    const refs = t.objectStore('refCounts');
    let chapter: ReadyChapterRecord | null = null;
    let freed: string[] = [];
    t.oncomplete = () => resolve({ freedShas: freed, chapter });
    t.onerror = () => reject(t.error ?? new Error('移除就绪章节失败'));
    t.onabort = () => reject(t.error ?? new Error('移除就绪章节被中止'));
    const get = chapters.get(key);
    get.onsuccess = () => {
      chapter = (get.result as ReadyChapterRecord | undefined) ?? null;
      chapters.delete(key);
      const shas = chapter?.shas ?? [];
      let left = shas.length;
      if (left === 0) return;
      freed = [];
      for (const sha of shas) {
        const rg = refs.get(sha);
        rg.onsuccess = () => {
          const prev = rg.result as RefCountRecord | undefined;
          const next = Math.max(0, (prev?.count ?? 1) - 1);
          if (next === 0) {
            refs.delete(sha);
            freed.push(sha);
          } else {
            refs.put({ sha256: sha, count: next });
          }
          if (--left === 0) {
            // 事务在 oncomplete 时提交
          }
        };
      }
    };
  });
}

/**
 * 原子换版登记：删除同 key 旧记录、递减旧引用、写入新记录、递增新引用，
 * 全在同一事务内完成（来源换版“另开准备”用，不混装新旧摘要）。
 */
export async function replaceReadyChapter(
  record: ReadyChapterRecord,
  shas: string[],
): Promise<{ droppedShas: string[] }> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction(['readyChapters', 'refCounts'], 'readwrite');
    const chapters = t.objectStore('readyChapters');
    const refs = t.objectStore('refCounts');
    const dropped = new Set<string>();
    const newShaSet = new Set(shas);
    t.oncomplete = () => resolve({ droppedShas: [...dropped].filter((s) => !newShaSet.has(s)) });
    t.onerror = () => reject(t.error ?? new Error('换版登记失败'));
    t.onabort = () => reject(t.error ?? new Error('换版登记被中止'));

    const dec = (sha: string) => {
      const rg = refs.get(sha);
      rg.onsuccess = () => {
        const prev = rg.result as RefCountRecord | undefined;
        const next = Math.max(0, (prev?.count ?? 1) - 1);
        if (next === 0) {
          refs.delete(sha);
          dropped.add(sha);
        } else {
          refs.put({ sha256: sha, count: next });
        }
      };
    };
    const inc = (sha: string) => {
      const rg = refs.get(sha);
      rg.onsuccess = () => {
        const prev = rg.result as RefCountRecord | undefined;
        refs.put({ sha256: sha, count: (prev?.count ?? 0) + 1 });
      };
    };

    const oldGet = chapters.get(record.key);
    oldGet.onsuccess = () => {
      const old = oldGet.result as ReadyChapterRecord | undefined;
      chapters.put(record);
      // 先加后减：同时被新旧版本引用的摘要计数不变；旧版独有的降到 0 后删除
      for (const sha of new Set(shas)) inc(sha);
      for (const sha of new Set(old?.shas ?? [])) dec(sha);
    };
  });
}

/** 删除不再被任何章节引用的缓存（引用计数事务已保证只剩孤儿时才调用） */
export async function pruneUnreferencedNotes(shas: string[]): Promise<number> {
  if (shas.length === 0) return 0;
  const refs = (await listRefCounts()).map((r) => r.sha256);
  const keep = new Set(refs);
  const toDelete = shas.filter((s) => !keep.has(s));
  if (toDelete.length > 0) await deleteNotes(toDelete);
  return toDelete.length;
}

export async function listReadyChapters(bookId?: string): Promise<ReadyChapterRecord[]> {
  const all = (await tx('readyChapters', 'readonly', (s) => s.getAll())) as ReadyChapterRecord[];
  return all.filter((r) => (bookId ? r.bookId === bookId : true)).sort((a, b) => a.chapterPara - b.chapterPara);
}

export async function getReadyChapter(key: string): Promise<ReadyChapterRecord | undefined> {
  return tx('readyChapters', 'readonly', (s) => s.get(key)) as Promise<ReadyChapterRecord | undefined>;
}

export async function saveNote(note: StoredNote): Promise<void> {
  await tx('noteCache', 'readwrite', (s) => s.put(note));
}

export async function getNote(sha: string): Promise<StoredNote | undefined> {
  return tx('noteCache', 'readonly', (s) => s.get(sha)) as Promise<StoredNote | undefined>;
}

export async function listNotes(): Promise<StoredNote[]> {
  return (await tx('noteCache', 'readonly', (s) => s.getAll())) as StoredNote[];
}

/** 删除指定摘要的缓存内容；调用方须确保引用计数为 0 */
export async function deleteNotes(shas: string[]): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const t = db.transaction('noteCache', 'readwrite');
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error ?? new Error('删除注释缓存失败'));
    const s = t.objectStore('noteCache');
    for (const sha of shas) s.delete(sha);
  });
}

export async function listRefCounts(): Promise<RefCountRecord[]> {
  return (await tx('refCounts', 'readonly', (s) => s.getAll())) as RefCountRecord[];
}

export async function saveAnnotationConfig(config: AnnotationConfig): Promise<void> {
  await tx('annotationConfig', 'readwrite', (s) => s.put(config));
}

export async function getAnnotationConfig(): Promise<AnnotationConfig | undefined> {
  return tx('annotationConfig', 'readonly', (s) => s.get('annotation')) as Promise<AnnotationConfig | undefined>;
}

/** 清空注释缓存（仅测试/重置用；引用计数与章节一并清除） */
export async function clearAnnotationData(): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const t = db.transaction(['noteCache', 'readyChapters', 'refCounts'], 'readwrite');
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error ?? new Error('清空注释数据失败'));
    t.objectStore('noteCache').clear();
    t.objectStore('readyChapters').clear();
    t.objectStore('refCounts').clear();
  });
}

// ---------------------------------------------------------------- settings

export async function saveSettings(settings: ReaderSettings): Promise<void> {
  await tx('settings', 'readwrite', (s) => s.put(settings));
}

export async function getSettings(): Promise<ReaderSettings | undefined> {
  return tx('settings', 'readonly', (s) => s.get('global')) as Promise<ReaderSettings | undefined>;
}
