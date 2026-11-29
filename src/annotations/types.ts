/**
 * 关联注释（离线阅读）的数据模型。
 *
 * 核心思想：
 *  - 注释目录用「注号 + 内容 SHA-256」定位原始 UTF-8 字节，并声明字节长度、
 *    内部引用清单和所属包；摘要才是身份，注号不能替代摘要。
 *  - 同一内容可被多章引用；缓存按摘要去重，引用计数按“已就绪章节”维护。
 *  - 传输是本地模拟器（不接真实网站）：单通道、串行请求、每次 30ms 启动等待，
 *    内容按每 100 字节 1ms（向上取整）推进模拟时钟；控制帧只计数、不计时。
 */

/** 注号，例如 "n1" */
export type NoteId = string;
/** 内容 SHA-256，小写十六进制 64 位 */
export type Sha256 = string;
/** 获取策略：逐注 / 按目录整包 */
export type FetchStrategy = 'single' | 'package';

/** 注释目录项：注号 + 摘要 → 原始字节 */
export interface CatalogEntry {
  noteId: NoteId;
  sha256: Sha256;
  /** 原始 UTF-8 字节长度（以目录声明为准，取回后仍须实测） */
  byteLength: number;
  /** 目录声明的内部引用清单（顺序有意义；解析正文后须与之一致） */
  refs: NoteId[];
  /** 所属包 */
  packageId: string;
}

/** 一个来源版本下的完整注释目录 */
export interface SourceCatalog {
  sourceId: string;
  /** 来源版本（换版后摘要可能变化） */
  version: string;
  /** 该目录固定的书版 */
  bookEdition: string;
  entries: CatalogEntry[];
}

/** 已解析的注释正文 */
export interface ParsedNote {
  text: string;
  refs: NoteId[];
}

/** 从图书清单读到的“某章直接引用的注号” */
export interface ChapterNoteManifest {
  /** 章首稳定段落号（章的身份） */
  para: number;
  noteIds: NoteId[];
}

export interface BookAnnotations {
  sourceId: string;
  /** 图书清单声明的来源版本（注释目录版本）；未声明时取模拟源默认版 */
  sourceVersion?: string;
  chapters: ChapterNoteManifest[];
}

/** 闭包中的一项：一条去重后的注释内容 */
export interface ClosureNode {
  sha256: Sha256;
  entry: CatalogEntry;
  /** 同一内容可能对应多个注号（内容寻址） */
  noteIds: NoteId[];
  /** 从本章直接引用出发的引用链（首个发现路径） */
  chain: NoteId[];
}

export interface MissingRef {
  noteId: NoteId;
  /** 引用链：章直接引用 → … → 缺失注号 */
  chain: NoteId[];
}

export interface ClosureResult {
  /** 按广度优先发现顺序，每个内容只出现一次 */
  nodes: ClosureNode[];
  missing: MissingRef[];
  /** 含重复与缺失项的完整遍历顺序（调试用） */
  visitedIds: NoteId[];
}

/** 一次传输请求的记录（教学计时，非真实 HTTP 测量） */
export interface RequestRecord {
  kind: 'single' | 'package';
  /** 单注为摘要，整包为包名 */
  target: string;
  /** 请求开始 / 结束时的模拟时钟（ms） */
  startMs: number;
  endMs: number;
  /** 启动等待 30ms */
  startupMs: number;
  /** 内容传输时间：⌈字节/100⌉ ms（仅内容字节，控制帧不计时） */
  deliveryMs: number;
  /** 控制帧次数（单列统计，不参与计时） */
  controlFrames: number;
  /** 响应中的注释原始内容字节数（含本策略下用不到的成员） */
  contentBytes: number;
  ok: boolean;
  error: string | null;
}

/** 一组请求的汇总 */
export interface TransferStats {
  requests: number;
  controlFrames: number;
  contentBytes: number;
  /** 本次闭包实际需要的去重字节数 */
  neededBytes: number;
  /** 下载了但闭包用不到的字节数（整包策略） */
  unusedBytes: number;
  startupMs: number;
  deliveryMs: number;
  /** 模拟时钟总耗时（若并行则为墙钟；本应用单通道串行） */
  clockMs: number;
}

/** 失败链的一节 */
export interface FailureItem {
  /** 失败的注号（若失败发生在包级/请求级则为空） */
  noteId?: NoteId;
  packageId?: string;
  reason: string;
  /** 引用链：章 → … → 失败项 */
  chain: NoteId[];
}

/** 整包接收时的临时接收区 */
export interface StagingPeak {
  /** 峰值时暂存区里的原始内容字节（含用不到的成员） */
  peakBytes: number;
  /** 本包声明内容总字节 */
  packageBytes: number;
  packageId: string;
  /** 其中闭包用不到的字节 */
  unusedBytes: number;
}

/** 一次准备运行的结果摘要（持久化到就绪章节记录） */
export interface PrepareOutcome {
  status: 'ready' | 'failed' | 'cancelled' | 'capacity';
  chapterPara: number;
  strategy: FetchStrategy;
  catalogVersion: string;
  requests: RequestRecord[];
  stats: TransferStats;
  failures: FailureItem[];
  /** 未完成时仍保留的已验证内容字节（供重试） */
  retainedBytes: number;
  stagingPeaks: StagingPeak[];
  /** 容量不足时需要的新增字节与实际可移除章节 */
  capacity?: CapacityBlock;
}

export interface CapacityBlock {
  neededBytes: number;
  usedBytes: number;
  capacityBytes: number;
  shortfallBytes: number;
  /** 可移除的章节及释放字节（按释放量降序） */
  removable: Array<{ chapterPara: number; title: string; freedBytes: number }>;
}

/** 已原子登记的就绪章节记录 */
export interface ReadyChapterRecord {
  /** bookId|bookEdition|chapterPara */
  key: string;
  bookId: string;
  bookEdition: string;
  chapterPara: number;
  chapterTitle: string;
  /** 固定下来的目录（版本 + 全部目录项），之后不随来源更新而漂移 */
  catalogVersion: string;
  catalog: SourceCatalog;
  noteIds: NoteId[];
  shas: Sha256[];
  strategy: FetchStrategy;
  stats: TransferStats;
  preparedAt: number;
  /** 准备本包时的暂存区峰值（另列，不计入配额） */
  stagingPeaks?: StagingPeak[];
}

/** 缓存中的注释内容（按摘要去重） */
export interface StoredNote {
  sha256: Sha256;
  byteLength: number;
  /** 原始 UTF-8 字节 */
  bytes: ArrayBuffer;
  text: string;
  refs: NoteId[];
  noteIds: NoteId[];
  /** 由哪些来源版本验证过（记录来源，不混装身份） */
  catalogVersions: string[];
  addedAt: number;
}

/** 引用计数：sha → 仍需要它的就绪章节数 */
export interface RefCountRecord {
  sha256: Sha256;
  count: number;
}

export interface AnnotationConfig {
  id: 'annotation';
  capacityBytes: number;
  offlineMode: boolean;
  strategy: FetchStrategy;
}

export const DEFAULT_ANNOTATION_CONFIG: AnnotationConfig = {
  id: 'annotation',
  capacityBytes: 700,
  offlineMode: false,
  strategy: 'single',
};

/** 打开注释时的来源锚点 */
export type NoteOrigin =
  | { kind: 'body'; para: number; cp: number }
  | { kind: 'note'; fromNoteId: NoteId; fromSha: Sha256; refIndex: number };

/** 阅读路径中的一帧 */
export interface NoteFrame {
  noteId: NoteId;
  sha256: Sha256;
  text: string;
  refs: NoteId[];
  origin: NoteOrigin;
  /** 本次打开时是否来自瞬时在线取阅（未入离线缓存） */
  transient: boolean;
}

/** 打开注释的记录（每次打开都记来源锚点） */
export interface OpenLogEntry {
  noteId: NoteId;
  sha256: Sha256;
  origin: NoteOrigin;
  at: number;
}

/** 路径中遇到环时的提示 */
export interface CycleHit {
  noteId: NoteId;
  /** 已在路径中的第几帧（0 起） */
  frameIndex: number;
}
