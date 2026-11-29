import { useEffect, useState } from 'react';
import { useAnnotations } from '../hooks/useAnnotations';
import { annotationStore } from '../state/annotationStore';
import { noteCount } from '../annotations/format';
import { useReader } from '../hooks/useReader';
import { store as readerStore } from '../state/readerStore';
import type { SimulatorFaults } from '../annotations/simulator';

/** 面板：准备范围、实际请求、失败链、配额、来源版本、注释打开入口 */
export function AnnotationsPanel() {
  const a = useAnnotations();
  useReader();
  const [fault, setFault] = useState<'none' | 'stall' | 'corrupt'>('none');
  const [removeSelection, setRemoveSelection] = useState<number[]>([]);

  useEffect(() => {
    void annotationStore.refresh();
    // 面板打开时对齐一次库中状态（配额、就绪清单、打开记录）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!a.book) {
    return (
      <div className="panel">
        <h2>关联注释（离线）</h2>
        <p className="hint">当前图书没有声明注释来源。导入带 annotations 清单的图书后可用。</p>
      </div>
    );
  }

  const faultsFor = (): ((i: number) => SimulatorFaults | undefined) | undefined => {
    if (fault === 'none') return undefined;
    if (fault === 'stall') return () => ({ stallAfterBytes: 250 });
    return () => ({ corruptSha: a.catalog?.entries[1]?.sha256 ?? null });
  };

  const readyVersions = [...new Set(a.readyChapters.map((r) => r.catalogVersion))];
  const mixed = readyVersions.length > 1 || (readyVersions.length === 1 && readyVersions[0] !== a.pinnedVersion);

  return (
    <div className="panel">
      <h2>关联注释（离线）</h2>
      {mixed && (
        <div className="anno-capacity">
          当前目录版本 <b>{a.pinnedVersion}</b>，已就绪记录来自 <b>{readyVersions.join('、')}</b>。
          已就绪章节继续沿其固定目录打开；要改用新版本，请对相应章节“准备本章”另开准备
          （全部校验通过后原子替换，不混装新旧摘要）。
        </div>
      )}

      <div className="anno-section">
        <div className="anno-row">
          <label>
            来源版本：
            <select
              value={a.pinnedVersion ?? ''}
              onChange={(e) => void annotationStore.setPinnedVersion(e.target.value)}
            >
              {a.sourceVersions.map((v) => (
                <option key={v.version} value={v.version}>
                  {v.label}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className="anno-row">
          <label>
            获取策略：
            <select value={a.config.strategy} onChange={(e) => annotationStore.setStrategy(e.target.value as 'single' | 'package')}>
              <option value="single">逐注（少取无关，多次启动等待）</option>
              <option value="package">整包（少请求，多下无用成员）</option>
            </select>
          </label>
        </div>
        <div className="anno-row">
          <label>
            离线配额（字节）：
            <input
              type="number"
              min={0}
              step={100}
              value={a.config.capacityBytes}
              onChange={(e) => annotationStore.setCapacity(Number(e.target.value))}
            />
          </label>
        </div>
        <div className="anno-row">
          <label className="checkbox">
            <input type="checkbox" checked={a.offlineMode} onChange={(e) => annotationStore.setOfflineMode(e.target.checked)} />
            离线模式（仅打开已保留内容）
          </label>
        </div>
        <div className="anno-quota">
          配额占用（最终保留去重字节）：<b>{a.usedBytes}</b> / {a.config.capacityBytes} 字节
          {a.stagingPeakBytes > 0 && <span className="tag">暂存区峰值另列：{a.stagingPeakBytes} 字节</span>}
        </div>
      </div>

      <h3>准备范围（各章直接引用 → 闭包）</h3>
      <ul className="anno-chapters">
        {a.chapterPlans.map((p) => {
          const ready = p.ready;
          const stale = ready && ready.catalogVersion !== a.pinnedVersion;
          return (
            <li key={p.manifest.para} className="anno-chapter">
              <div className="anno-chapter-head">
                <b>{p.title}</b>
                {ready ? <span className="tag ok">离线就绪</span> : <span className="tag">未准备</span>}
                {stale && <span className="tag warn">来源已换版（就绪记录仍属 {ready!.catalogVersion}）</span>}
              </div>
              <div className="anno-meta">
                直接引用：{p.manifest.noteIds.join('、') || '（无）'} · 闭包 {p.closure.nodes.length} 条 /{' '}
                {noteCount(p.closure.nodes.length)} 去重
                {p.closure.missing.length > 0 && (
                  <span className="tag warn">缺目录项 {p.closure.missing.length}</span>
                )}
              </div>
              {p.expectedSingle && p.expectedPackage && (
                <div className="anno-meta">
                  逐注：{p.expectedSingle.requests} 次请求 · 内容 {p.expectedSingle.contentBytes}B · 控制{' '}
                  {p.expectedSingle.controlFrames} 次 · 启动+传输 {p.expectedSingle.clockMs}ms（需要{' '}
                  {p.expectedSingle.neededBytes}B，无关 {p.expectedSingle.unusedBytes}B）
                  <br />
                  整包：{p.expectedPackage.requests} 次请求 · 内容 {p.expectedPackage.contentBytes}B · 控制{' '}
                  {p.expectedPackage.controlFrames} 次 · 启动+传输 {p.expectedPackage.clockMs}ms（需要{' '}
                  {p.expectedPackage.neededBytes}B，无关 {p.expectedPackage.unusedBytes}B）
                  <br />
                  逐注路径的 30ms 启动等待可累加；整包请求少但需下载并校验可能用不到的成员。应用默认使用下方所选策略。
                  <br />
                  <span className="tag">以上为教学模拟时延，不是真实 HTTP 测量</span>
                </div>
              )}
              {p.closure.nodes.length > 0 && (
                <details className="anno-scope">
                  <summary>
                    闭包明细（{p.closure.nodes.length} 条，去重 {p.closure.nodes.reduce((s, n) => s + n.entry.byteLength, 0)}B）
                  </summary>
                  <ul>
                    {p.closure.nodes.map((n) => (
                      <li key={n.sha256}>
                        {n.noteIds.join('/')} · {n.entry.byteLength}B · 包 {n.entry.packageId} · 摘要{' '}
                        {n.sha256.slice(0, 10)}… · 引用 {n.entry.refs.join('、') || '（无）'} · 路径 {n.chain.join(' → ')}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
              {p.closure.missing.length > 0 && (
                <div className="anno-failures">
                  缺目录项：
                  <ul>
                    {p.closure.missing.map((m, i) => (
                      <li key={i}>
                        {m.noteId}：引用链 {m.chain.join(' → ')}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              <div className="anno-actions">
                <button
                  title="跳到本章正文"
                  onClick={() =>
                    readerStore.goToChapterStart(
                      readerStore.chaptersInfo().findIndex((c) => c.startPara === p.manifest.para),
                    )
                  }
                >
                  跳到本章
                </button>
                <button
                  className="primary"
                  onClick={() =>
                    void annotationStore.prepareChapter(p.manifest.para, p.title, { faultsFor: faultsFor() })
                  }
                >
                  准备本章
                </button>
                {ready && (
                  <button
                    onClick={async () => {
                      await annotationStore.removeReadyChapter(p.manifest.para);
                    }}
                  >
                    移除就绪（释放引用计数）
                  </button>
                )}
              </div>
            </li>
          );
        })}
      </ul>

      <div className="anno-section">
        <label>
          故障注入：
          <select value={fault} onChange={(e) => setFault(e.target.value as typeof fault)}>
            <option value="none">无</option>
            <option value="stall">中途断流（250 字节后）</option>
            <option value="corrupt">坏摘要（第 2 条内容篡改）</option>
          </select>
        </label>
        <button onClick={() => annotationStore.cancelPrepare()}>取消当前准备</button>
        <div className="anno-meta">
          故障注入对下方“准备本章”生效（用于演示断流/坏摘要后的保留与重试）。
          {a.run && (a.run.phase === 'fetch' || a.run.phase === 'closure') && (
            <span className="tag warn">准备中…（可随时取消）</span>
          )}
        </div>
      </div>

      {a.run && (
        <div className="anno-run">
          <h3>本次准备：{a.run.chapterTitle}</h3>
          <div className="anno-meta">
            阶段 {a.run.phase} · 请求 {a.run.requestIndex}/{a.run.requestTotal} · {a.run.message}
          </div>
          {a.run.expected && (
            <div className="anno-meta">
              预演：{a.run.expected.requests} 请求 / 内容 {a.run.expected.contentBytes}B（需要 {a.run.expected.neededBytes}B，无关{' '}
              {a.run.expected.unusedBytes}B）· 启动 {a.run.expected.startupMs}ms + 传输{a.run.expected.deliveryMs}ms ={' '}
              {a.run.expected.clockMs}ms · 控制 {a.run.expected.controlFrames} 次
            </div>
          )}
          {a.lastRequests.length > 0 && (
            <table className="anno-table">
              <thead>
                <tr>
                  <th>#</th>
                  <th>请求</th>
                  <th>内容B</th>
                  <th>控制</th>
                  <th>启动/传输</th>
                  <th>结果</th>
                </tr>
              </thead>
              <tbody>
                {a.lastRequests.map((r, i) => (
                  <tr key={i} className={r.ok ? '' : 'bad'}>
                    <td>{i + 1}</td>
                    <td title={r.target}>{r.kind === 'single' ? `单注 ${r.target.slice(0, 10)}…` : `整包 ${r.target}`}</td>
                    <td>{r.contentBytes}</td>
                    <td>{r.controlFrames}</td>
                    <td>
                      {r.startupMs}+{r.deliveryMs}ms
                    </td>
                    <td>{r.ok ? '成功' : r.error ?? '失败'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {a.failures.length > 0 && (
            <div className="anno-failures">
              失败链：
              <ul>
                {a.failures.map((f, i) => (
                  <li key={i}>
                    {f.chain.length > 0 ? f.chain.join(' → ') : f.packageId ?? f.noteId ?? '（请求级）'}：{f.reason}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {a.run.capacity && (
            <div className="anno-capacity">
              <b>容量不足</b>：需新增 {a.run.capacity.neededBytes}B，已用 {a.run.capacity.usedBytes}/
              {a.run.capacity.capacityBytes}B，差 {a.run.capacity.shortfallBytes}B。
              <div>可移除章节（勾选后统一确认；确认前不破坏已有可读章节）：</div>
              <ul>
                {a.run.capacity.removable.map((r) => (
                  <li key={r.chapterPara}>
                    <label className="checkbox">
                      <input
                        type="checkbox"
                        checked={removeSelection.includes(r.chapterPara)}
                        onChange={(e) =>
                          setRemoveSelection((prev) =>
                            e.target.checked
                              ? [...prev, r.chapterPara]
                              : prev.filter((p) => p !== r.chapterPara),
                          )
                        }
                      />
                      {r.title}（释放 {r.freedBytes}B）
                    </label>
                  </li>
                ))}
                {a.run.capacity.removable.length === 0 && <li>没有可移除的章节（均被他章共用）</li>}
              </ul>
              <button
                className="primary"
                disabled={removeSelection.length === 0}
                onClick={async () => {
                  await annotationStore.confirmCapacityRemoval(removeSelection);
                  setRemoveSelection([]);
                }}
              >
                确认移除所选（{removeSelection.length}）
              </button>
            </div>
          )}
          {a.run.outcome?.status !== 'ready' && a.run.outcome && (
            <button className="primary" onClick={() => void annotationStore.retryChapter(a.run!.chapterPara, a.run!.chapterTitle)}>
              重试本章（保留已验证内容）
            </button>
          )}
        </div>
      )}

      <h3>打开注释</h3>
      <div className="anno-meta">从正文锚点（段 {a.chapterPlans[0]?.manifest.para ?? '—'}）打开首个直接引用：</div>
      <div className="anno-actions">
        {a.chapterPlans.map((p) => (
          <button
            key={p.manifest.para}
            disabled={!p.ready}
            title={p.ready ? '从正文打开本章首个注' : '本章未离线就绪'}
            onClick={() => {
              const id = p.manifest.noteIds[0];
              if (id) void annotationStore.openFromBody(id, { para: p.manifest.para, cp: 0 });
            }}
          >
            {p.title} → 注
          </button>
        ))}
      </div>
      <p className="hint">
        注释目录以注号和内容 SHA-256 定位原始 UTF-8 字节；取回后校验实际字节长度、摘要与解析出的引用清单。
        整包策略不把未采用的成员写入配额，但暂存峰值另列。离线时只能打开已保留内容。
      </p>
    </div>
  );
}
