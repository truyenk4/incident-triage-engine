import { GoogleGenAI } from '@google/genai';
import type pino from 'pino';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { pool } from './client.js';

// ── Constants ──

const EMBEDDING_DIMS = 768;
const EMBEDDING_MODEL = 'gemini-embedding-001';

const TENANTS = [
  {
    id: '11111111-1111-4111-8111-111111111111',
    slug: 'shop-giay',
    name: 'Shop Giày Sneaker Hub',
  },
  {
    id: '22222222-2222-4222-8222-222222222222',
    slug: 'dien-tu-techzone',
    name: 'Cửa hàng Điện tử TechZone',
  },
] as const;

const POLICY_DOCUMENTS = [
  {
    id: 'aaaa1111-1111-4111-8111-111111111101',
    tenantId: TENANTS[0].id,
    title: 'Chính sách đổi trả giày trong 7 ngày',
    chunkIndex: 0,
    content:
      'Shop Giày Sneaker Hub hỗ trợ đổi size hoặc trả hàng trong vòng 7 ngày kể từ khi đơn hàng ở trạng thái DELIVERED. Sản phẩm phải còn nguyên hộp, tem mác và chưa qua sử dụng ngoài trời. Mọi yêu cầu hoàn tiền vượt quá 200.000 VND phải chuyển nhân viên kiểm tra thực tế sản phẩm.',
  },
  {
    id: 'aaaa1111-1111-4111-8111-111111111102',
    tenantId: TENANTS[0].id,
    title: 'Chính sách hoàn tiền nhanh lỗi nhẹ vào ví nội bộ',
    chunkIndex: 1,
    content:
      'Đối với đơn hàng đã giao thành công (DELIVERED) gặp lỗi nhẹ như bẩn đế, bung chỉ nhỏ, trầy hộp hoặc giao thiếu tất/dây giày, khách hàng được hỗ trợ hoàn tiền nhanh vào ví nội bộ tối đa 200.000 VND mà không cần gửi trả hàng.',
  },
  {
    id: 'aaaa1111-1111-4111-8111-111111111103',
    tenantId: TENANTS[0].id,
    title: 'Quy định đơn hàng đang vận chuyển (SHIPPING) và đã hủy (CANCELLED)',
    chunkIndex: 2,
    content:
      'Shop Giày Sneaker Hub không thực hiện hoàn tiền tự động đối với đơn hàng đang ở trạng thái SHIPPING hoặc CANCELLED. Nếu khách hàng yêu cầu hủy hoặc khiếu nại khi đơn đang giao, hệ thống phải chuyển nhân viên hỗ trợ xử lý trực tiếp với đơn vị vận chuyển.',
  },
  {
    id: 'bbbb2222-2222-4222-8222-222222222201',
    tenantId: TENANTS[1].id,
    title: 'Chính sách đổi trả và hoàn tiền phụ kiện điện tử TechZone',
    chunkIndex: 0,
    content:
      'Cửa hàng Điện tử TechZone bảo hành 1 đổi 1 trong 15 ngày đối với lỗi kỹ thuật từ nhà sản xuất. Với phụ kiện như cáp sạc, củ sạc có giá trị đến 200.000 VND trên đơn hàng đã giao (DELIVERED), khách hàng có thể nhận hoàn tiền ngay vào ví nội bộ khi cung cấp mô tả lỗi.',
  },
  {
    id: 'bbbb2222-2222-4222-8222-222222222202',
    tenantId: TENANTS[1].id,
    title: 'Quy trình phê duyệt hoàn tiền thiết bị giá trị cao trên 200.000 VND',
    chunkIndex: 1,
    content:
      'Mọi yêu cầu hoàn tiền cho thiết bị điện tử (tai nghe, bàn phím, chuột) có số tiền hoàn lớn hơn 200.000 VND hoặc đơn hàng chưa giao thành công (SHIPPING, CANCELLED) bắt buộc phải chuyển sang trạng thái chờ nhân viên kỹ thuật kiểm định và phê duyệt thủ công.',
  },
] as const;

const ORDERS = [
  {
    id: '33331111-1111-4111-8111-111111111101',
    tenantId: TENANTS[0].id,
    orderCode: 'ORD-SHOE-101',
    customerId: 'cust-shoe-01',
    status: 'DELIVERED',
    totalAmount: 180000,
    deliveredAt: '2026-12-03T10:00:00.000Z',
    items: [
      {
        id: '44441111-1111-4111-8111-111111111101',
        sku: 'SHOE-CARE-KIT',
        productName: 'Bộ vệ sinh giày Sneaker & Tất cổ cao',
        quantity: 1,
        unitPrice: 180000,
      },
    ],
  },
  {
    id: '33331111-1111-4111-8111-111111111102',
    tenantId: TENANTS[0].id,
    orderCode: 'ORD-SHOE-102',
    customerId: 'cust-shoe-02',
    status: 'DELIVERED',
    totalAmount: 1250000,
    deliveredAt: '2026-12-04T15:30:00.000Z',
    items: [
      {
        id: '44441111-1111-4111-8111-111111111102',
        sku: 'SNK-RUNNER-42',
        productName: 'Giày Sneaker Runner Pro (Size 42)',
        quantity: 1,
        unitPrice: 1250000,
      },
    ],
  },
  {
    id: '33331111-1111-4111-8111-111111111103',
    tenantId: TENANTS[0].id,
    orderCode: 'ORD-SHOE-103',
    customerId: 'cust-shoe-01',
    status: 'SHIPPING',
    totalAmount: 890000,
    deliveredAt: null,
    items: [
      {
        id: '44441111-1111-4111-8111-111111111103',
        sku: 'CANVAS-CLS-40',
        productName: 'Giày Canvas Classic Trắng (Size 40)',
        quantity: 1,
        unitPrice: 890000,
      },
    ],
  },
  {
    id: '33331111-1111-4111-8111-111111111104',
    tenantId: TENANTS[0].id,
    orderCode: 'ORD-SHOE-104',
    customerId: 'cust-shoe-03',
    status: 'CANCELLED',
    totalAmount: 450000,
    deliveredAt: null,
    items: [
      {
        id: '44441111-1111-4111-8111-111111111104',
        sku: 'SLIDE-ULTRA-41',
        productName: 'Dép Slide Ultra Đen (Size 41)',
        quantity: 1,
        unitPrice: 450000,
      },
    ],
  },
  {
    id: '33332222-2222-4222-8222-222222222201',
    tenantId: TENANTS[1].id,
    orderCode: 'ORD-TECH-201',
    customerId: 'cust-tech-01',
    status: 'DELIVERED',
    totalAmount: 195000,
    deliveredAt: '2026-12-02T09:15:00.000Z',
    items: [
      {
        id: '44442222-2222-4222-8222-222222222201',
        sku: 'TZ-USBC-100W',
        productName: 'Cáp sạc nhanh USB-C 100W bọc dù 2m',
        quantity: 1,
        unitPrice: 195000,
      },
    ],
  },
  {
    id: '33332222-2222-4222-8222-222222222202',
    tenantId: TENANTS[1].id,
    orderCode: 'ORD-TECH-202',
    customerId: 'cust-tech-02',
    status: 'DELIVERED',
    totalAmount: 2490000,
    deliveredAt: '2026-12-05T11:45:00.000Z',
    items: [
      {
        id: '44442222-2222-4222-8222-222222222202',
        sku: 'TZ-ANC-X2',
        productName: 'Tai nghe chống ồn chủ động ANC X2',
        quantity: 1,
        unitPrice: 2490000,
      },
    ],
  },
  {
    id: '33332222-2222-4222-8222-222222222203',
    tenantId: TENANTS[1].id,
    orderCode: 'ORD-TECH-203',
    customerId: 'cust-tech-01',
    status: 'SHIPPING',
    totalAmount: 650000,
    deliveredAt: null,
    items: [
      {
        id: '44442222-2222-4222-8222-222222222203',
        sku: 'TZ-MOUSE-ERGO',
        productName: 'Chuột không dây Ergonomic Silent',
        quantity: 1,
        unitPrice: 650000,
      },
    ],
  },
  {
    id: '33332222-2222-4222-8222-222222222204',
    tenantId: TENANTS[1].id,
    orderCode: 'ORD-TECH-204',
    customerId: 'cust-tech-03',
    status: 'CANCELLED',
    totalAmount: 3200000,
    deliveredAt: null,
    items: [
      {
        id: '44442222-2222-4222-8222-222222222204',
        sku: 'TZ-MECH-75',
        productName: 'Bàn phím cơ Wireless 75% Aluminum',
        quantity: 1,
        unitPrice: 3200000,
      },
    ],
  },
] as const;

const WALLETS = [
  { id: '55551111-1111-4111-8111-111111111101', tenantId: TENANTS[0].id, customerId: 'cust-shoe-01', balance: 50000 },
  { id: '55551111-1111-4111-8111-111111111102', tenantId: TENANTS[0].id, customerId: 'cust-shoe-02', balance: 0 },
  { id: '55551111-1111-4111-8111-111111111103', tenantId: TENANTS[0].id, customerId: 'cust-shoe-03', balance: 20000 },
  { id: '55552222-2222-4222-8222-222222222201', tenantId: TENANTS[1].id, customerId: 'cust-tech-01', balance: 100000 },
  { id: '55552222-2222-4222-8222-222222222202', tenantId: TENANTS[1].id, customerId: 'cust-tech-02', balance: 0 },
  { id: '55552222-2222-4222-8222-222222222203', tenantId: TENANTS[1].id, customerId: 'cust-tech-03', balance: 0 },
] as const;

// ── Embedding Helpers ──

/**
 * Generates a deterministic normalized 768-dim fallback vector when GEMINI_API_KEY
 * is absent so local/offline Docker smoke tests remain executable with zero paid APIs.
 */
function buildDeterministicEmbedding(text: string): number[] {
  const vector = new Array<number>(EMBEDDING_DIMS).fill(0);
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    const idx = (code * 31 + i * 17) % EMBEDDING_DIMS;
    vector[idx] = (vector[idx] ?? 0) + ((code % 97) + 1) / 100;
  }

  let norm = 0;
  for (let i = 0; i < EMBEDDING_DIMS; i += 1) {
    const val = vector[i] ?? 0;
    norm += val * val;
  }
  const magnitude = Math.sqrt(norm) || 1;
  return vector.map((v) => Number((v / magnitude).toFixed(6)));
}

async function generatePolicyEmbedding(
  ai: GoogleGenAI | null,
  text: string,
  log: pino.Logger,
): Promise<number[]> {
  if (!ai) {
    return buildDeterministicEmbedding(text);
  }

  try {
    const response = await ai.models.embedContent({
      model: EMBEDDING_MODEL,
      contents: text,
      config: { outputDimensionality: EMBEDDING_DIMS },
    });
    const values = response.embeddings?.[0]?.values;
    if (values && values.length === EMBEDDING_DIMS) {
      return values;
    }
    log.warn(
      { expectedDims: EMBEDDING_DIMS, actualDims: values?.length ?? 0 },
      'Unexpected embedding dimensions from Gemini; falling back to deterministic vector',
    );
    return buildDeterministicEmbedding(text);
  } catch (err) {
    log.warn({ err }, 'Gemini embedding request failed during seed; falling back to deterministic vector');
    return buildDeterministicEmbedding(text);
  }
}

function toPgVectorLiteral(values: readonly number[]): string {
  return `[${values.join(',')}]`;
}

// ── Seed Runner ──

async function seed(): Promise<void> {
  const seedLogger = logger.child({ module: 'db-seed' });
  const geminiApiKey = env.GEMINI_API_KEY;
  const ai = geminiApiKey ? new GoogleGenAI({ apiKey: geminiApiKey }) : null;

  if (!ai) {
    seedLogger.info('GEMINI_API_KEY not set; using deterministic 768-dim fallback embeddings');
  }

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    for (const tenant of TENANTS) {
      await client.query(
        `INSERT INTO tenants (id, slug, name)
         VALUES ($1, $2, $3)
         ON CONFLICT (id) DO UPDATE SET slug = EXCLUDED.slug, name = EXCLUDED.name`,
        [tenant.id, tenant.slug, tenant.name],
      );
    }

    for (const order of ORDERS) {
      await client.query(
        `INSERT INTO orders (id, tenant_id, order_code, customer_id, status, total_amount, refunded_amount, delivered_at)
         VALUES ($1, $2, $3, $4, $5, $6, 0, $7)
         ON CONFLICT (id) DO UPDATE SET
           status = EXCLUDED.status,
           total_amount = EXCLUDED.total_amount,
           delivered_at = EXCLUDED.delivered_at`,
        [
          order.id,
          order.tenantId,
          order.orderCode,
          order.customerId,
          order.status,
          order.totalAmount,
          order.deliveredAt,
        ],
      );

      for (const item of order.items) {
        await client.query(
          `INSERT INTO order_items (id, tenant_id, order_id, sku, product_name, quantity, unit_price)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (id) DO NOTHING`,
          [
            item.id,
            order.tenantId,
            order.id,
            item.sku,
            item.productName,
            item.quantity,
            item.unitPrice,
          ],
        );
      }
    }

    for (const wallet of WALLETS) {
      await client.query(
        `INSERT INTO customer_wallets (id, tenant_id, customer_id, balance)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (tenant_id, customer_id) DO NOTHING`,
        [wallet.id, wallet.tenantId, wallet.customerId, wallet.balance],
      );
    }

    for (const doc of POLICY_DOCUMENTS) {
      const embedding = await generatePolicyEmbedding(
        ai,
        `${doc.title}\n${doc.content}`,
        seedLogger,
      );
      const vectorLiteral = toPgVectorLiteral(embedding);

      await client.query(
        `INSERT INTO policy_documents (id, tenant_id, title, chunk_index, content, embedding)
         VALUES ($1, $2, $3, $4, $5, $6::vector(768))
         ON CONFLICT (id) DO UPDATE SET
           title = EXCLUDED.title,
           content = EXCLUDED.content,
           embedding = EXCLUDED.embedding`,
        [doc.id, doc.tenantId, doc.title, doc.chunkIndex, doc.content, vectorLiteral],
      );
    }

    await client.query('COMMIT');
    seedLogger.info(
      {
        tenants: TENANTS.length,
        orders: ORDERS.length,
        wallets: WALLETS.length,
        policyDocuments: POLICY_DOCUMENTS.length,
      },
      'Seed completed successfully',
    );
  } catch (err) {
    await client.query('ROLLBACK');
    seedLogger.error({ err }, 'Seed failed and rolled back');
    process.exitCode = 1;
  } finally {
    client.release();
    await pool.end();
  }
}

void seed();

