"use client";

import { useEffect, useState } from "react";
import { loadSession, type StoreSession } from "@/lib/refref-browser";
import Script from "next/script";
import { refrefConfig } from "@/lib/refref-config";

async function initRefRefWidget({ user, signal }: StoreSession) {
  async function getToken() {
    const response = await fetch("/api/refref/token", {
      headers: { "X-Acme-User": user.id },
      cache: "no-store",
      signal,
    });
    if (!response.ok) throw new Error("Widget unavailable");
    const { token } = (await response.json()) as { token: string };
    signal.throwIfAborted();
    return token;
  }
  const token = await getToken();
  const host = window as Window & {
    RefRef?: { push(command: [string, ...unknown[]]): void };
  };
  host.RefRef ??= [];
  host.RefRef.push(["init", { token, getToken, apiUrl: refrefConfig.apiUrl }]);
}

export default function DashboardPage() {
  const [session, setSession] = useState<StoreSession | null>(null);
  const [error, setError] = useState("");
  const [loggingOut, setLoggingOut] = useState(false);
  useEffect(() => loadSession(setSession), []);

  const handleLogout = async () => {
    if (!session || loggingOut) return;
    setLoggingOut(true);
    setError("");
    try {
      session.signal.throwIfAborted();
      const response = await fetch("/api/logout", {
        method: "POST",
        headers: { "X-Acme-User": session.user.id },
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      if (session.signal.aborted) return;
      if (response.status === 409) return window.location.reload();
      if (!response.ok) throw new Error("Logout not confirmed");
      setSession(null);
      window.location.replace("/login");
    } catch {
      if (session.signal.aborted) return;
      setLoggingOut(false);
      setError("Logout not confirmed. Please try again.");
    }
  };

  if (!session) {
    return (
      <div style={{ maxWidth: "800px", margin: "100px auto", padding: "20px" }}>
        <p>Loading...</p>
      </div>
    );
  }

  const { user, storageBonusMb } = session;

  return (
    <div style={{ maxWidth: "800px", margin: "100px auto", padding: "20px" }}>
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          marginBottom: "40px",
        }}
      >
        <h1>ACME Dashboard</h1>
        <button
          onClick={() => void handleLogout()}
          disabled={loggingOut}
          data-testid="acme-logout-button"
          style={{
            padding: "8px 16px",
            background: "#666",
            color: "white",
            border: "none",
            borderRadius: "4px",
            cursor: "pointer",
          }}
        >
          Logout
        </button>
      </div>

      {error && <div role="alert">{error}</div>}
      <div
        data-testid="acme-dashboard-content"
        style={{
          padding: "20px",
          background: "#f5f5f5",
          borderRadius: "8px",
        }}
      >
        <h2>Welcome, {user.name}!</h2>
        <p>
          <strong>Email:</strong> {user.email}
        </p>
        <p>
          <strong>User ID:</strong> {user.id}
        </p>
        <p>
          <strong>Bonus storage:</strong>{" "}
          <span data-testid="acme-bonus-storage">{storageBonusMb} MB</span>
        </p>

        <div style={{ marginTop: "20px" }}>
          <a
            href="/purchase"
            data-testid="purchase-link"
            style={{
              display: "inline-block",
              padding: "10px 20px",
              background: "#0070f3",
              color: "white",
              textDecoration: "none",
              borderRadius: "4px",
            }}
          >
            View Plans & Purchase
          </a>
        </div>
      </div>

      <div style={{ marginTop: "40px" }}>
        <h3>Refer & Earn</h3>
        <div
          id="refref-widget"
          data-testid="refref-widget-container"
          style={{
            marginTop: "20px",
            padding: "20px",
            background: "white",
            borderRadius: "8px",
            border: "1px solid #ddd",
          }}
        >
          {/* RefRef widget will be rendered here */}
        </div>
      </div>

      {/* RefRef Widget Script */}
      <Script
        src={refrefConfig.widgetScriptUrl}
        strategy="afterInteractive"
        onLoad={() => {
          void initRefRefWidget(session).catch(() => {
            if (!session.signal.aborted) setError("Referral Widget unavailable.");
          });
        }}
        onError={() => setError("Referral Widget unavailable.")}
      />
    </div>
  );
}
