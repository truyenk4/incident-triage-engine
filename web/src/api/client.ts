export interface PortalOrder {
  id: string;
  orderCode: string;
  customerId: string;
  status: string;
  totalAmount: number;
  refundedAmount: number;
}

export interface PortalTenant {
  id: string;
  slug: string;
  name: string;
  policyVersion: number;
  policies: Array<{ id: string; title: string }>;
  orders: PortalOrder[];
}

export interface TicketStatusResponse {
  ticket: {
    id: string;
    eventId: string;
    tenantId: string;
    customerId: string;
    orderId: string;
    orderCode: string;
    orderStatus: string;
    totalAmount: number;
    refundedAmount: number;
    message: string;
    status: string;
    proposedAction: string | null;
    proposedRefundAmount: number | null;
    proposedReason: string | null;
    resolutionNote: string | null;
    walletBalance: number;
    createdAt: string;
    updatedAt: string;
  };
  messages: Array<{
    externalMessageId: string;
    eventType: string;
    message: string;
    refundAmount?: number;
    sentAt: string;
  }>;
}

export interface ApprovalTicket {
  id: string;
  eventId: string;
  tenantId: string;
  tenantName: string;
  customerId: string;
  orderId: string;
  orderCode: string;
  orderStatus: string;
  totalAmount: number;
  refundedAmount: number;
  message: string;
  proposedAction: string | null;
  proposedRefundAmount: number | null;
  proposedReason: string | null;
  createdAt: string;
}

export interface DlqJob {
  jobId: string;
  ticketId: string;
  eventId: string;
  tenantId: string;
  customerId: string;
  orderId: string;
  failedReason: string;
  attemptsMade: number;
  failedAt: string;
  source: string;
}

export interface OpsMetricsResponse {
  summary: {
    totalEvents: number;
    totalPromptTokens: number;
    totalCompletionTokens: number;
    totalTokens: number;
    avgLatencyMs: number;
    cacheHits: number;
    cacheHitRate: number;
    policyBlocks: number;
    autoRefunds: number;
    humanApprovals: number;
    humanRejections: number;
  };
  recentLogs: Array<{
    id: string;
    ticketId: string;
    tenantId: string;
    eventType: string;
    modelName: string | null;
    toolName: string | null;
    policyVerdict: string;
    totalTokens: number;
    latencyMs: number;
    actor: string;
    createdAt: string;
  }>;
}

export const API_BASE_URL = (import.meta.env.VITE_API_URL || '').replace(/\/+$/, '');

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API_BASE_URL}${url}`, {
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
    ...init,
  });
  const data = (await res.json()) as T & { message?: string };
  if (!res.ok) {
    throw new Error(data.message ?? `HTTP ${String(res.status)}`);
  }
  return data;
}

export const apiClient = {
  getTenants(): Promise<{ tenants: PortalTenant[] }> {
    return requestJson('/api/v1/portal/tenants');
  },

  submitComplaint(payload: {
    event_id: string;
    tenant_id: string;
    customer_id: string;
    order_id: string;
    message: string;
  }): Promise<{ status: string; ticketId: string; eventId: string }> {
    return requestJson('/api/v1/webhooks/tickets', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  getTicketStatus(ticketId: string, tenantId: string): Promise<TicketStatusResponse> {
    return requestJson(
      `/api/v1/portal/tickets/${encodeURIComponent(ticketId)}?tenantId=${encodeURIComponent(tenantId)}`,
    );
  },

  getApprovals(): Promise<{ approvals: ApprovalTicket[] }> {
    return requestJson('/api/v1/ops/approvals');
  },

  approveTicket(
    ticketId: string,
    body: { tenantId: string; reviewerId: string; overrideAmount?: number; note?: string },
  ): Promise<{ status: string; ticketId: string; newBalance: number }> {
    return requestJson(`/api/v1/ops/tickets/${encodeURIComponent(ticketId)}/approve`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  rejectTicket(
    ticketId: string,
    body: { tenantId: string; reviewerId: string; reason: string },
  ): Promise<{ status: string; ticketId: string }> {
    return requestJson(`/api/v1/ops/tickets/${encodeURIComponent(ticketId)}/reject`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  getDlq(): Promise<{ jobs: DlqJob[] }> {
    return requestJson('/api/v1/ops/dlq');
  },

  getMetrics(): Promise<OpsMetricsResponse> {
    return requestJson('/api/v1/ops/metrics');
  },
};

