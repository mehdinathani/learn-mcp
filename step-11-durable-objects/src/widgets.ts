import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import ordersTableHtml from "../widgets-dist/orders-table.html?raw";
import salesChartHtml from "../widgets-dist/sales-chart.html?raw";
import orderFormHtml from "../widgets-dist/order-form.html?raw";

/**
 * The ui:// addresses tools point to. Each widget is a fixed screen built
 * from React and the standard MCP Apps SDK; the model picks which one to show
 * by choosing the tool, and every tool result still carries text for hosts
 * that cannot render widgets.
 */
export const WIDGET_URIS = {
  ordersTable: "ui://stockroom/orders-table.html",
  salesChart: "ui://stockroom/sales-chart.html",
  orderForm: "ui://stockroom/order-form.html",
} as const;

const WIDGETS = [
  {
    uri: WIDGET_URIS.ordersTable,
    name: "Stockroom orders table",
    description: "Interactive table of a company's orders with totals.",
    html: ordersTableHtml,
  },
  {
    uri: WIDGET_URIS.salesChart,
    name: "Stockroom sales chart",
    description: "Interactive bar chart of a company's sales summary.",
    html: salesChartHtml,
  },
  {
    uri: WIDGET_URIS.orderForm,
    name: "Stockroom order form",
    description: "Interactive form that creates an order through create_order.",
    html: orderFormHtml,
  },
];

export function registerWidgetResources(server: McpServer): void {
  for (const widget of WIDGETS) {
    registerAppResource(
      server,
      widget.name,
      widget.uri,
      { description: widget.description },
      async () => ({
        contents: [
          {
            uri: widget.uri,
            mimeType: RESOURCE_MIME_TYPE,
            text: widget.html,
          },
        ],
      }),
    );
  }
}
