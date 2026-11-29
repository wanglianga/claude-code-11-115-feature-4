/**
 * 注释离线准备：目录/摘要校验、闭包、模拟器计时、获取计划、样例对账。
 */
import { describe, expect, it } from 'vitest';
import { sha256Hex, utf8Encode } from '../src/annotations/sha256';
import {
  buildSampleWorld,
  NOTE_BYTES,
  SAMPLE_VERSION,
  SAMPLE_VERSION_B,
  PACKAGE_ID,
} from '../src/annotations/sample';
import { computeClosure } from '../src/annotations/closure';
import { planFetch } from '../src/annotations/planner';
import { AnnotationSimulator, buildSimulatorSource } from '../src/annotations/simulator';
import { verifyNoteBytes } from '../src/annotations/catalog';

function world(version = SAMPLE_VERSION) {
  const w = buildSampleWorld(version);
  const source = buildSimulatorSource(
    w.catalog,
    w.catalog.entries.map((e) => ({ sha256: e.sha256, text: w.contentBySha.get(e.sha256)! })),
  );
  return { ...w, source, sim: new AnnotationSimulator(source) };
}

describe('SHA-256', () => {
  it('与已知向量一致', () => {
    expect(sha256Hex(new Uint8Array())).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(sha256Hex(utf8Encode('abc'))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});

describe('样例目录', () => {
  it('含 10 条注的包，每注恰 100 字节', () => {
    const w = world();
    expect(w.catalog.entries).toHaveLength(10);
    for (const e of w.catalog.entries) {
      expect(e.byteLength).toBe(NOTE_BYTES);
      expect(utf8Encode(w.contentBySha.get(e.sha256)!).length).toBe(NOTE_BYTES);
      expect(e.packageId).toBe(PACKAGE_ID);
    }
  });

  it('正文解析出的引用清单与目录声明一致', () => {
    const w = world();
    for (const e of w.catalog.entries) {
      const bytes = utf8Encode(w.contentBySha.get(e.sha256)!);
      expect(verifyNoteBytes(e, bytes)).toMatchObject({ ok: true });
    }
    expect(w.catalog.entries.find((e) => e.noteId === 'n1')!.refs).toEqual(['n2']);
    expect(w.catalog.entries.find((e) => e.noteId === 'n4')!.refs).toEqual(['n1']);
  });
});

describe('闭包', () => {
  it('从 n1 出发得到 4 条注，环 n4→n1 不当作缺失，每个内容只取一次', () => {
    const w = world();
    const c = computeClosure({ catalog: w.catalog, noteIds: ['n1'] });
    expect(c.missing).toHaveLength(0);
    expect(c.nodes.map((n) => n.entry.noteId).sort()).toEqual(['n1', 'n2', 'n3', 'n4']);
    expect(new Set(c.nodes.map((n) => n.sha256)).size).toBe(4);
    expect(c.nodes.reduce((s, n) => s + n.entry.byteLength, 0)).toBe(400);
  });

  it('缺目录项列出引用链', () => {
    const w = world();
    const catalog = structuredClone(w.catalog);
    catalog.entries = catalog.entries.filter((e) => e.noteId !== 'n3');
    const c = computeClosure({ catalog, noteIds: ['n1'] });
    expect(c.missing).toHaveLength(1);
    expect(c.missing[0]).toEqual({ noteId: 'n3', chain: ['n1', 'n2', 'n3'] });
  });

  it('指定摘要时不用同名新注替换（源换版场景）', () => {
    const a = world(SAMPLE_VERSION);
    const b = world(SAMPLE_VERSION_B);
    // 用 A 版固定 n3 的摘要，却拿 B 版目录来求闭包：应报告缺项，而不是取 B 版新 n3
    const pinned = new Map([['n3', a.shaOf.get('n3')!]]);
    const c = computeClosure({ catalog: b.catalog, noteIds: ['n1'], pinned });
    expect(c.missing.some((m) => m.noteId === 'n3')).toBe(true);
  });

  it('闭包只需 1 条时的样例', () => {
    const w = world();
    const c = computeClosure({ catalog: w.catalog, noteIds: ['n5'] });
    expect(c.nodes).toHaveLength(1);
    expect(c.nodes[0].entry.noteId).toBe('n5');
  });
});

describe('模拟器与获取计划', () => {
  it('逐注：4 条 400 字节 124ms，控制 4 次', () => {
    const w = world();
    const c = computeClosure({ catalog: w.catalog, noteIds: ['n1'] });
    const plan = planFetch(w.catalog, c, 'single');
    expect(plan.expected).toMatchObject({
      requests: 4,
      contentBytes: 400,
      neededBytes: 400,
      unusedBytes: 0,
      controlFrames: 4,
      startupMs: 120,
      deliveryMs: 4,
      clockMs: 124,
    });
    // 逐条实际送达核对
    let clock = 0;
    let bytes = 0;
    for (const r of plan.requests) {
      const resp = w.sim.deliver({ kind: r.kind, noteId: r.noteId, sha256: r.sha256 });
      expect(resp.ok).toBe(true);
      clock += resp.clockMs;
      bytes += resp.contentBytes;
    }
    expect(bytes).toBe(400);
    expect(clock).toBe(124);
  });

  it('整包：1000 字节 40ms，控制 11 次，无关字节 600', () => {
    const w = world();
    const c = computeClosure({ catalog: w.catalog, noteIds: ['n1'] });
    const plan = planFetch(w.catalog, c, 'package');
    expect(plan.expected).toMatchObject({
      requests: 1,
      contentBytes: 1000,
      neededBytes: 400,
      unusedBytes: 600,
      controlFrames: 11,
      startupMs: 30,
      deliveryMs: 10,
      clockMs: 40,
    });
    const r = plan.requests[0];
    const resp = w.sim.deliver({ kind: 'package', packageId: r.packageId });
    expect(resp.ok).toBe(true);
    expect(resp.contentBytes).toBe(1000);
    expect(resp.clockMs).toBe(40);
    expect(resp.controlFrames).toBe(11);
  });

  it('闭包只需 1 条：逐注 31ms/100B，整包 40ms/1000B', () => {
    const w = world();
    const c = computeClosure({ catalog: w.catalog, noteIds: ['n5'] });
    const single = planFetch(w.catalog, c, 'single').expected;
    const pkg = planFetch(w.catalog, c, 'package').expected;
    expect(single).toMatchObject({ clockMs: 31, contentBytes: 100, unusedBytes: 0 });
    expect(pkg).toMatchObject({ clockMs: 40, contentBytes: 1000, unusedBytes: 900 });
  });

  it('中途断流：只送达部分字节，如实报告缺失', () => {
    const w = world();
    const resp = w.sim.deliver({ kind: 'package', packageId: PACKAGE_ID, faults: { stallAfterBytes: 250 } });
    expect(resp.ok).toBe(false);
    expect(resp.contentBytes).toBe(250);
    expect(resp.missingBytes).toBe(750);
    expect(resp.clockMs).toBe(30 + 3);
    const complete = resp.delivered.filter((d) => d.complete);
    expect(complete).toHaveLength(2);
  });

  it('坏摘要：长度与引用清单不变但摘要不符', () => {
    const w = world();
    const entry = w.catalog.entries.find((e) => e.noteId === 'n2')!;
    const resp = w.sim.deliver({ kind: 'single', noteId: 'n2', sha256: entry.sha256, faults: { corruptSha: entry.sha256 } });
    const d = resp.delivered[0];
    expect(d.bytes.length).toBe(entry.byteLength);
    const v = verifyNoteBytes(entry, d.bytes);
    expect(v).toMatchObject({ ok: false, code: 'hash' });
  });
});

describe('两路都校验实际字节长度、摘要、引用清单（不信包名/请求成功）', () => {
  it('目录声明长度不符 ⇒ 长度错误', () => {
    const w = world();
    const entry = { ...w.catalog.entries[0], byteLength: 99 };
    const bytes = utf8Encode(w.contentBySha.get(entry.sha256)!);
    const v = verifyNoteBytes(entry, bytes);
    expect(v).toMatchObject({ ok: false, code: 'length' });
  });

  it('正文实际引用与目录声明不符 ⇒ 引用清单错误', () => {
    const w = world();
    const entry = { ...w.catalog.entries.find((e) => e.noteId === 'n1')!, refs: ['n5'] };
    const bytes = utf8Encode(w.contentBySha.get(entry.sha256)!);
    const v = verifyNoteBytes(entry, bytes);
    expect(v).toMatchObject({ ok: false, code: 'refs' });
  });

  it('整包里用不到的坏成员不影响，但闭包成员坏则失败', () => {
    const w = world();
    // 篡改包内 n7（闭包用不到）：整包请求本身仍成功返回，n7 校验会失败
    const n7 = w.catalog.entries.find((e) => e.noteId === 'n7')!;
    const resp = w.sim.deliver({ kind: 'package', packageId: PACKAGE_ID, faults: { corruptSha: n7.sha256 } });
    expect(resp.ok).toBe(true); // 传输完整
    const d = resp.delivered.find((x) => x.sha256 === n7.sha256)!;
    const v = verifyNoteBytes(n7, d.bytes);
    expect(v.ok).toBe(false); // 校验拦下
  });
});
