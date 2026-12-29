import { createRoot } from "react-dom/client";
import "./styles.css";
import { Frame, Status, formatCount, formatMoney, toolErrorText, useWidgetResult } from "./shared";
import type { OrdersResult } from "./types";

function OrdersTable() {
  const { isConnected, error, result, widgetError } = useWidgetResult("Stockroom Orders Table");

  if (error) {
    return (
      <Frame title="Orders">
        <Status tone="error" title="Could not connect to the chat app." detail={error.message} />
      </Frame>
    );
  }

  if (widgetError) {
    return (
      <Frame title="Orders">
        <Status tone="error" title="The orders widget stopped." detail={widgetError} />
      </Frame>
    );
  }

  if (!result) {
    return (
      <Frame title="Orders">
        <Status
          title="Loading orders…"
          detail={isConnected ? "Waiting for the list_orders result." : "Connecting to Stockroom."}
        />
      </Frame>
    );
  }

  if (result.isError) {
    return (
      <Frame title="Orders">
        <Status
          tone="error"
          title="Could not load orders"
          detail={toolErrorText(result) ?? "The server refused the request. Try again."}
        />
      </Frame>
    );
  }

  const data = result.structuredContent as unknown as OrdersResult | undefined;
  if (!data || !Array.isArray(data.orders) || !data.summary || !data.page) {
    return (
      <Frame title="Orders">
        <Status
          tone="error"
          title="No order data"
          detail="The tool result did not include the structured orders this table needs."
        />
      </Frame>
    );
  }

  return (
    <Frame title="Orders" subtitle={`Showing ${data.orders.length} on this page`}>
      <div className="summary-strip">
        <div>
          <span>Orders matching</span>
          <strong>{formatCount(data.summary.orders)}</strong>
        </div>
        <div>
          <span>Total value</span>
          <strong>{formatMoney(data.summary.revenue)}</strong>
        </div>
        <div>
          <span>On this page</span>
          <strong>{formatCount(data.page.returned)}</strong>
        </div>
      </div>

      {data.orders.length === 0 ? (
        <Status
          title="No orders found"
          detail="No orders match these filters. Try a wider date range or a different customer or product."
        />
      ) : (
        <div className="table-wrap">
          <table>
            <caption className="sr-only">Orders matching the current filters</caption>
            <thead>
              <tr>
                <th scope="col">Order</th>
                <th scope="col">Date</th>
                <th scope="col">Customer</th>
                <th scope="col">City</th>
                <th scope="col" className="num">
                  Lines
                </th>
                <th scope="col" className="num">
                  Total
                </th>
              </tr>
            </thead>
            <tbody>
              {data.orders.map((order) => (
                <tr key={order.orderNumber}>
                  <td>{order.orderNumber}</td>
                  <td>{order.orderedOn}</td>
                  <td>{order.customer}</td>
                  <td>{order.city}</td>
                  <td className="num">{formatCount(order.lines)}</td>
                  <td className="num">{formatMoney(order.total)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {data.page.hasMore ? (
        <p className="hint">More orders match these filters. Ask in the chat for the next page to see the rest.</p>
      ) : null}
    </Frame>
  );
}

createRoot(document.getElementById("root")!).render(<OrdersTable />);
