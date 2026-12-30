import { useEffect, useRef, useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";
import { Frame, Status, formatMoney, toolErrorText, useWidgetResult } from "./shared";
import type { CreatedOrder, OrderFormOptions, ToolResult } from "./types";

type LineDraft = { id: number; product: string; quantity: number };

const MAX_LINES = 50;
const MAX_QUANTITY = 100_000;

function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

function OrderForm() {
  const { app, isConnected, error, result, widgetError } = useWidgetResult("Stockroom Order Form");
  const nextLineId = useRef(1);

  const [options, setOptions] = useState<OrderFormOptions | null>(null);
  const [customer, setCustomer] = useState("");
  const [orderNumber, setOrderNumber] = useState("");
  const [orderedOn, setOrderedOn] = useState(todayIso());
  const [lines, setLines] = useState<LineDraft[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [created, setCreated] = useState<CreatedOrder | null>(null);

  function initialLine(fromOptions: OrderFormOptions): LineDraft[] {
    const first = fromOptions.products[0]?.name ?? "";
    return first ? [{ id: nextLineId.current++, product: first, quantity: 1 }] : [];
  }

  useEffect(() => {
    if (!result || result.isError) return;
    const parsed = result.structuredContent as unknown as OrderFormOptions | undefined;
    if (!parsed || !Array.isArray(parsed.customers) || !Array.isArray(parsed.products)) return;

    setOptions(parsed);
    setCustomer(parsed.customers[0]?.name ?? "");
    setOrderNumber("");
    setOrderedOn(todayIso());
    setLines(initialLine(parsed));
    setSubmitError(null);
    setCreated(null);
  }, [result]);

  function updateLine(id: number, patch: Partial<LineDraft>) {
    setLines((current) => current.map((line) => (line.id === id ? { ...line, ...patch } : line)));
  }

  function addLine() {
    if (!options) return;
    const used = new Set(lines.map((line) => line.product));
    const nextProduct = options.products.find((product) => !used.has(product.name))?.name;
    if (!nextProduct || lines.length >= Math.min(MAX_LINES, options.products.length)) return;
    setLines((current) => [...current, { id: nextLineId.current++, product: nextProduct, quantity: 1 }]);
  }

  function removeLine(id: number) {
    setLines((current) => (current.length <= 1 ? current : current.filter((line) => line.id !== id)));
  }

  async function submitOrder(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!app || !options || submitting) return;

    if (customer.trim() === "") {
      setSubmitError("Choose a customer before submitting the order.");
      return;
    }
    if (lines.length === 0) {
      setSubmitError("Add at least one product line before submitting the order.");
      return;
    }
    if (lines.some((line) => line.product.trim() === "" || !Number.isInteger(line.quantity) || line.quantity < 1)) {
      setSubmitError("Each line needs a product and a whole-number quantity of 1 or more.");
      return;
    }

    const argumentsPayload: Record<string, unknown> = {
      customer,
      lines: lines.map((line) => ({ product: line.product, quantity: line.quantity })),
    };
    if (orderNumber.trim() !== "") argumentsPayload.orderNumber = orderNumber.trim();
    if (orderedOn !== "") argumentsPayload.orderedOn = orderedOn;

    setSubmitting(true);
    setSubmitError(null);
    try {
      const response = await app.callServerTool({
        name: "create_order",
        arguments: argumentsPayload,
      });
      const responseResult = response as unknown as ToolResult;
      if (responseResult.isError) {
        setSubmitError(toolErrorText(responseResult) ?? "The order was not created. Check the details and try again.");
        return;
      }
      const order = responseResult.structuredContent as unknown as CreatedOrder | undefined;
      if (!order || typeof order.orderNumber !== "string") {
        setSubmitError("The server answered without an order summary. Check the orders table before trying again.");
        return;
      }
      setCreated(order);
    } catch (cause) {
      setSubmitError(cause instanceof Error ? cause.message : "The order could not be sent. Try again.");
    } finally {
      setSubmitting(false);
    }
  }

  function startAnotherOrder() {
    if (!options) return;
    setCreated(null);
    setSubmitError(null);
    setOrderNumber("");
    setOrderedOn(todayIso());
    setLines(initialLine(options));
  }

  if (error) {
    return (
      <Frame title="New order">
        <Status tone="error" title="Could not connect to the chat app." detail={error.message} />
      </Frame>
    );
  }

  if (widgetError) {
    return (
      <Frame title="New order">
        <Status tone="error" title="The order form stopped." detail={widgetError} />
      </Frame>
    );
  }

  if (!result) {
    return (
      <Frame title="New order">
        <Status
          title="Loading order form…"
          detail={isConnected ? "Waiting for the open_order_form result." : "Connecting to Stockroom."}
        />
      </Frame>
    );
  }

  if (result.isError) {
    return (
      <Frame title="New order">
        <Status
          tone="error"
          title="Could not open the order form"
          detail={toolErrorText(result) ?? "The server refused the request. Try again."}
        />
      </Frame>
    );
  }

  const parsed = result.structuredContent as unknown as OrderFormOptions | undefined;
  const hasFormData =
    parsed !== undefined && Array.isArray(parsed.customers) && Array.isArray(parsed.products);

  if (!options) {
    return (
      <Frame title="New order">
        {hasFormData ? (
          <Status title="Preparing order form…" detail="Loading this company's customers and products." />
        ) : (
          <Status
            tone="error"
            title="No form data"
            detail="The tool result did not include the customers and products this form needs."
          />
        )}
      </Frame>
    );
  }

  if (created) {
    return (
      <Frame title="New order" subtitle="Created successfully">
        <Status
          tone="success"
          title={`Order ${created.orderNumber} created`}
          detail={`${created.customer} (${created.city}) · ${created.orderedOn}`}
        />
        <div className="table-wrap">
          <table>
            <caption className="sr-only">Lines in the created order</caption>
            <thead>
              <tr>
                <th scope="col">Line</th>
                <th scope="col">Product</th>
                <th scope="col" className="num">
                  Qty
                </th>
                <th scope="col" className="num">
                  Unit price
                </th>
                <th scope="col" className="num">
                  Total
                </th>
              </tr>
            </thead>
            <tbody>
              {created.lines.map((line) => (
                <tr key={line.lineNo}>
                  <td>{line.lineNo}</td>
                  <td>{line.product}</td>
                  <td className="num">{line.quantity}</td>
                  <td className="num">{formatMoney(line.unitPrice)}</td>
                  <td className="num">{formatMoney(line.lineTotal)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="hint">Order total: {formatMoney(created.total)}</p>
        <div className="actions">
          <button type="button" onClick={startAnotherOrder}>
            New order
          </button>
        </div>
      </Frame>
    );
  }

  const unavailable = options.customers.length === 0 || options.products.length === 0;

  return (
    <Frame title="New order" subtitle="Fill in the order and submit it from here.">
      {unavailable ? (
        <Status
          title="This company cannot take an order yet"
          detail={
            options.customers.length === 0
              ? "Add a customer to this company before creating an order."
              : "Add a product to this company before creating an order."
          }
        />
      ) : (
        <form onSubmit={submitOrder} noValidate>
          <div className="form-grid">
            <div>
              <label htmlFor="customer">Customer</label>
              <select id="customer" value={customer} onChange={(event) => setCustomer(event.target.value)}>
                {options.customers.map((entry) => (
                  <option key={entry.name} value={entry.name}>
                    {entry.name} — {entry.city}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="orderNumber">Order number (optional)</label>
              <input
                id="orderNumber"
                value={orderNumber}
                onChange={(event) => setOrderNumber(event.target.value)}
                placeholder="Leave blank to generate one"
                maxLength={40}
                pattern="[A-Za-z0-9][A-Za-z0-9_-]{0,39}"
              />
            </div>
            <div>
              <label htmlFor="orderedOn">Order date</label>
              <input
                id="orderedOn"
                type="date"
                value={orderedOn}
                onChange={(event) => setOrderedOn(event.target.value)}
              />
            </div>
          </div>

          <fieldset>
            <legend>Product lines</legend>
            {lines.map((line, index) => (
              <div className="line-row" key={line.id}>
                <div>
                  <label htmlFor={`product-${line.id}`}>Product for line {index + 1}</label>
                  <select
                    id={`product-${line.id}`}
                    value={line.product}
                    onChange={(event) => updateLine(line.id, { product: event.target.value })}
                  >
                    {options.products.map((product) => (
                      <option key={product.name} value={product.name}>
                        {product.name} — {formatMoney(product.unitPrice)}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label htmlFor={`quantity-${line.id}`}>Quantity</label>
                  <input
                    id={`quantity-${line.id}`}
                    type="number"
                    min={1}
                    max={MAX_QUANTITY}
                    step={1}
                    value={line.quantity}
                    onChange={(event) => {
                      const next = Number(event.target.value);
                      updateLine(line.id, { quantity: Number.isFinite(next) ? next : 0 });
                    }}
                  />
                </div>
                <button
                  type="button"
                  className="link"
                  onClick={() => removeLine(line.id)}
                  disabled={lines.length <= 1}
                  aria-label={`Remove line ${index + 1}`}
                >
                  Remove
                </button>
              </div>
            ))}
            <button
              type="button"
              onClick={addLine}
              disabled={lines.length >= Math.min(MAX_LINES, options.products.length)}
            >
              Add product line
            </button>
          </fieldset>

          {submitError ? (
            <Status tone="error" title="Order not created" detail={submitError} />
          ) : null}

          <div className="actions">
            <button type="submit" className="primary" disabled={submitting}>
              {submitting ? "Creating order…" : "Create order"}
            </button>
            <span className="hint">The server copies each product's current list price.</span>
          </div>
        </form>
      )}
    </Frame>
  );
}

createRoot(document.getElementById("root")!).render(<OrderForm />);
