import { useCallback, useEffect, useState } from 'react';
import {
  apiClient,
  type ApprovalTicket,
  type DlqJob,
  type OpsMetricsResponse,
} from '../api/client';

export function OpsDashboardPage() {
  const [approvals, setApprovals] = useState<ApprovalTicket[]>([]);
  const [dlqJobs, setDlqJobs] = useState<DlqJob[]>([]);
  const [metrics, setMetrics] = useState<OpsMetricsResponse | null>(null);
  const [overrideAmounts, setOverrideAmounts] = useState<Record<string, string>>({});
  const [busyTicketId, setBusyTicketId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    try {
      const [approvalsRes, dlqRes, metricsRes] = await Promise.all([
        apiClient.getApprovals(),
        apiClient.getDlq(),
        apiClient.getMetrics(),
      ]);
      setApprovals(approvalsRes.approvals);
      setDlqJobs(dlqRes.jobs);
      setMetrics(metricsRes);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Không tải được dữ liệu Ops');
    }
  }, []);

  useEffect(() => {
    void loadAll();
    const timer = setInterval(() => {
      void loadAll();
    }, 5000);
    return () => clearInterval(timer);
  }, [loadAll]);

  const handleApprove = async (ticket: ApprovalTicket) => {
    setBusyTicketId(ticket.id);
    setError(null);
    try {
      const customRaw = overrideAmounts[ticket.id];
      const parsedAmount = customRaw ? Number(customRaw) : undefined;
      await apiClient.approveTicket(ticket.id, {
        tenantId: ticket.tenantId,
        reviewerId: 'ops-admin-01',
        ...(parsedAmount && Number.isInteger(parsedAmount) && parsedAmount > 0
          ? { overrideAmount: parsedAmount }
          : {}),
      });
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Approve thất bại');
    } finally {
      setBusyTicketId(null);
    }
  };

  const handleReject = async (ticket: ApprovalTicket) => {
    setBusyTicketId(ticket.id);
    setError(null);
    try {
      await apiClient.rejectTicket(ticket.id, {
        tenantId: ticket.tenantId,
        reviewerId: 'ops-admin-01',
        reason: 'Không đủ điều kiện hoàn tiền theo kiểm tra thủ công.',
      });
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Reject thất bại');
    } finally {
      setBusyTicketId(null);
    }
  };

  const summary = metrics?.summary;

  return (
    <div>
      {error && <div className="error-banner">{error}</div>}

      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          marginBottom: 14,
        }}
      >
        <h2 style={{ margin: 0 }}>AI Telemetry &amp; Guardrail Metrics</h2>
        <button type="button" className="btn btn-ghost" onClick={() => void loadAll()}>
          Làm mới dữ liệu
        </button>
      </div>

      <div className="kpi-grid">
        <div className="kpi-card">
          <div className="kpi-label">Tổng Token Tiêu Thụ</div>
          <div className="kpi-value">{summary?.totalTokens.toLocaleString('vi-VN') ?? 0}</div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">Độ Trễ Trung Bình</div>
          <div className="kpi-value">{summary ? `${String(summary.avgLatencyMs)} ms` : '0 ms'}</div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">Semantic Cache Hits (0 Token)</div>
          <div className="kpi-value">
            {summary?.cacheHits ?? 0} ({summary?.cacheHitRate ?? 0}%)
          </div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">Policy Guardrail Blocks</div>
          <div className="kpi-value">{summary?.policyBlocks ?? 0}</div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">Auto Refunds / Human Approved</div>
          <div className="kpi-value">
            {summary?.autoRefunds ?? 0} / {summary?.humanApprovals ?? 0}
          </div>
        </div>
      </div>

      <div className="card" style={{ marginBottom: 18 }}>
        <h2>Hàng chờ Phê duyệt Thủ công (NEEDS_HUMAN_APPROVAL: {approvals.length})</h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Tenant / Đơn hàng</th>
                <th>Nội dung khiếu nại &amp; Lý do chặn</th>
                <th>Số tiền đề xuất</th>
                <th>Thao tác</th>
              </tr>
            </thead>
            <tbody>
              {approvals.length === 0 && (
                <tr>
                  <td colSpan={4} className="muted">
                    Hiện chưa có ticket nào cần duyệt thủ công.
                  </td>
                </tr>
              )}
              {approvals.map((t) => (
                <tr key={t.id}>
                  <td>
                    <div>
                      <strong>{t.tenantName}</strong>
                    </div>
                    <div className="muted">
                      {t.orderCode} ({t.orderStatus})
                    </div>
                    <div className="muted">
                      Còn hoàn được: {(t.totalAmount - t.refundedAmount).toLocaleString('vi-VN')}{' '}
                      VND
                    </div>
                  </td>
                  <td>
                    <div>{t.message}</div>
                    <div className="muted" style={{ color: '#fbbf24', marginTop: 4 }}>
                      {t.proposedReason ?? 'Chuyển nhân viên kiểm tra'}
                    </div>
                  </td>
                  <td style={{ minWidth: 160 }}>
                    <input
                      type="number"
                      min={1}
                      placeholder={
                        t.proposedRefundAmount !== null
                          ? String(t.proposedRefundAmount)
                          : 'Nhập số VND'
                      }
                      value={
                        overrideAmounts[t.id] ??
                        (t.proposedRefundAmount !== null ? String(t.proposedRefundAmount) : '')
                      }
                      onChange={(e) =>
                        setOverrideAmounts((prev) => ({ ...prev, [t.id]: e.target.value }))
                      }
                    />
                  </td>
                  <td>
                    <div className="actions-row">
                      <button
                        type="button"
                        className="btn btn-success"
                        disabled={busyTicketId === t.id}
                        onClick={() => void handleApprove(t)}
                      >
                        Approve
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger"
                        disabled={busyTicketId === t.id}
                        onClick={() => void handleReject(t)}
                      >
                        Reject
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="grid-2">
        <div className="card">
          <h2>Dead Letter Queue (ticket-triage-dlq: {dlqJobs.length})</h2>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Ticket</th>
                  <th>Nguồn &amp; Lỗi</th>
                  <th>Attempts</th>
                </tr>
              </thead>
              <tbody>
                {dlqJobs.length === 0 && (
                  <tr>
                    <td colSpan={3} className="muted">
                      Không có job lỗi trong DLQ.
                    </td>
                  </tr>
                )}
                {dlqJobs.map((job) => (
                  <tr key={`${job.jobId}-${job.ticketId}`}>
                    <td>
                      <code>{job.ticketId.slice(0, 8)}...</code>
                    </td>
                    <td>
                      <div>
                        <span className="badge badge-red">{job.source}</span>
                      </div>
                      <div className="muted">{job.failedReason}</div>
                    </td>
                    <td>{job.attemptsMade}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <div className="card">
          <h2>Nhật ký AI Audit Logs gần nhất</h2>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Event</th>
                  <th>Tool / Verdict</th>
                  <th>Tokens</th>
                  <th>Latency</th>
                </tr>
              </thead>
              <tbody>
                {(metrics?.recentLogs ?? []).length === 0 && (
                  <tr>
                    <td colSpan={4} className="muted">
                      Chưa có bản ghi ai_audit_logs.
                    </td>
                  </tr>
                )}
                {metrics?.recentLogs.map((log) => (
                  <tr key={log.id}>
                    <td>
                      <span className="badge badge-blue">{log.eventType}</span>
                    </td>
                    <td>
                      <div>{log.toolName ?? '—'}</div>
                      <div className="muted">{log.policyVerdict}</div>
                    </td>
                    <td>{log.totalTokens}</td>
                    <td>{log.latencyMs} ms</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
}

