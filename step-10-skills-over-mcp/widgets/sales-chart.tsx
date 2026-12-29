import { createRoot } from "react-dom/client";
import "./styles.css";
import { Frame, Status, columnLabel, formatCount, formatMoney, toolErrorText, useWidgetResult } from "./shared";
import type { SalesSummaryResult } from "./types";

type ChartPoint = {
  label: string;
  detail: string;
  value: number;
};

function buildPoints(data: SalesSummaryResult): ChartPoint[] {
  const labelColumn = data.columns[0] ?? "month";
  const valueColumn = data.columns.includes("revenue")
    ? "revenue"
    : data.columns.find((column) => column !== labelColumn) ?? labelColumn;

  return data.rows.map((row) => {
    const details = data.columns
      .filter((column) => column !== labelColumn && column !== valueColumn)
      .map((column) => `${columnLabel(column)}: ${formatCountOrText(row[column])}`)
      .join(" · ");
    return {
      label: String(row[labelColumn] ?? "—"),
      detail: details,
      value: Number(row[valueColumn] ?? 0) || 0,
    };
  });
}

function formatCountOrText(value: unknown): string {
  return typeof value === "number" ? formatCount(value) : String(value ?? "—");
}

function SalesChart() {
  const { isConnected, error, result, widgetError } = useWidgetResult("Stockroom Sales Chart");

  if (error) {
    return (
      <Frame title="Sales chart">
        <Status tone="error" title="Could not connect to the chat app." detail={error.message} />
      </Frame>
    );
  }

  if (widgetError) {
    return (
      <Frame title="Sales chart">
        <Status tone="error" title="The sales chart stopped." detail={widgetError} />
      </Frame>
    );
  }

  if (!result) {
    return (
      <Frame title="Sales chart">
        <Status
          title="Loading sales chart…"
          detail={
            isConnected ? "Waiting for the get_sales_summary result." : "Connecting to Stockroom."
          }
        />
      </Frame>
    );
  }

  if (result.isError) {
    return (
      <Frame title="Sales chart">
        <Status
          tone="error"
          title="Could not load the sales summary"
          detail={toolErrorText(result) ?? "The server refused the request. Try again."}
        />
      </Frame>
    );
  }

  const data = result.structuredContent as unknown as SalesSummaryResult | undefined;
  if (!data || !Array.isArray(data.rows) || !Array.isArray(data.columns)) {
    return (
      <Frame title="Sales chart">
        <Status
          tone="error"
          title="No sales data"
          detail="The tool result did not include the structured summary this chart needs."
        />
      </Frame>
    );
  }

  const points = buildPoints(data);
  const highest = Math.max(...points.map((point) => point.value), 0);

  return (
    <Frame title={data.title || "Sales chart"} subtitle={`${points.length} row${points.length === 1 ? "" : "s"}`}>
      {points.length === 0 ? (
        <Status
          title="No sales to chart yet"
          detail="This company has no orders in the selected period. Record an order first, then ask again."
        />
      ) : (
        <ul className="chart" aria-label={`${data.title || "Sales"} bar chart`}>
          {points.map((point, index) => {
            const percent = highest > 0 ? Math.max(2, Math.round((point.value / highest) * 100)) : 0;
            return (
              <li
                className="chart-row"
                key={`${point.label}-${index}`}
                aria-label={`${point.label}: ${formatMoney(point.value)}${point.detail ? ` (${point.detail})` : ""}`}
              >
                <span className="chart-label">
                  {point.label}
                  {point.detail ? <small>{point.detail}</small> : null}
                </span>
                <span className="chart-track" aria-hidden="true">
                  <span className="chart-bar" style={{ width: `${percent}%`, display: "block" }} />
                </span>
                <span className="chart-value">{formatMoney(point.value)}</span>
              </li>
            );
          })}
        </ul>
      )}
    </Frame>
  );
}

createRoot(document.getElementById("root")!).render(<SalesChart />);
