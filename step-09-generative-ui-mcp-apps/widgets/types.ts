/** Shapes shared between the widgets and the tools that feed them. */

export type ToolContent = { type: string; text?: string };

export type ToolResult = {
  isError?: boolean;
  structuredContent?: unknown;
  content?: ToolContent[];
};

export type OrderRow = {
  orderNumber: string;
  orderedOn: string;
  customer: string;
  city: string;
  lines: number;
  total: number;
};

export type OrdersResult = {
  orders: OrderRow[];
  summary: { orders: number; revenue: number };
  page: { limit: number; returned: number; hasMore: boolean; nextCursor: string | null };
};

export type SalesSummaryResult = {
  groupBy: "month" | "product" | "customer";
  title: string;
  columns: string[];
  rows: Record<string, unknown>[];
  rowCount: number;
};

export type OrderFormOptions = {
  customers: { name: string; city: string }[];
  products: { name: string; unitPrice: number }[];
};

export type CreatedOrder = {
  orderNumber: string;
  orderedOn: string;
  customer: string;
  city: string;
  lines: { lineNo: number; product: string; quantity: number; unitPrice: number; lineTotal: number }[];
  total: number;
};
