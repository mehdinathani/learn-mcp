import { useState, type ReactNode } from "react";
import { useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";
import type { ToolResult } from "./types";

/**
 * Connects one widget to the host with the standard MCP Apps APIs and keeps
 * the latest tool result. Every widget uses these same hooks, so behaviour
 * (theming, connection errors, result delivery) is identical in Claude and
 * ChatGPT.
 */
export function useWidgetResult(appName: string) {
  const [result, setResult] = useState<ToolResult | null>(null);
  const [widgetError, setWidgetError] = useState<string | null>(null);

  const { app, isConnected, error } = useApp({
    appInfo: { name: appName, version: "1.0.0" },
    capabilities: {},
    onAppCreated: (created) => {
      // Register before connect so the first tool result is never missed.
      created.ontoolresult = (toolResult) => {
        setWidgetError(null);
        setResult(toolResult as unknown as ToolResult);
      };
      created.onerror = (cause) => {
        setWidgetError(cause instanceof Error ? cause.message : String(cause));
      };
    },
  });

  // Applies the host's theme, fonts and CSS variables, including live changes.
  useHostStyles(app, app?.getHostContext());

  return { app, isConnected, error, result, widgetError };
}

/** The plain-text part of a tool result, used as the recoverable error text. */
export function toolErrorText(result: ToolResult | null): string | undefined {
  return result?.content?.find((item) => item.type === "text" && typeof item.text === "string")?.text;
}

export function formatMoney(value: number): string {
  const amount = Number.isFinite(value) ? value : 0;
  return new Intl.NumberFormat(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(amount);
}

export function formatCount(value: number): string {
  return new Intl.NumberFormat().format(Number.isFinite(value) ? value : 0);
}

export function columnLabel(key: string): string {
  const words = key.replace(/_/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function Frame(props: { title: string; subtitle?: string; children: ReactNode }) {
  return (
    <main className="widget">
      <header className="widget-header">
        <h1>{props.title}</h1>
        {props.subtitle ? <p className="subtitle">{props.subtitle}</p> : null}
      </header>
      {props.children}
    </main>
  );
}

export function Status(props: { title: string; detail?: string; tone?: "neutral" | "error" | "success" }) {
  const tone = props.tone ?? "neutral";
  return (
    <div
      className={`status status-${tone}`}
      role={tone === "error" ? "alert" : "status"}
      aria-live={tone === "error" ? "assertive" : "polite"}
    >
      <strong>{props.title}</strong>
      {props.detail ? <p>{props.detail}</p> : null}
    </div>
  );
}
