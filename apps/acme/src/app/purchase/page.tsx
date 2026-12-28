"use client";

import { useEffect, useRef, useState } from "react";
import {
  loadSession,
  purchasePlan,
  type StoreSession,
} from "@/lib/refref-browser";

const PRODUCTS = [
  { id: "basic", name: "Basic Plan", price: 9.99 },
  { id: "pro", name: "Pro Plan", price: 29.99 },
  { id: "enterprise", name: "Enterprise Plan", price: 99.99 },
];

export default function PurchasePage() {
  const [session, setSession] = useState<StoreSession | null>(null);
  const [selectedProduct, setSelectedProduct] = useState<string | null>(null);
  const [error, setError] = useState("");
  const busy = useRef(false);
  useEffect(() => loadSession(setSession), []);

  const handlePurchase = async (product: (typeof PRODUCTS)[number]) => {
    if (!session || busy.current || (selectedProduct && selectedProduct !== product.id)) return;
    busy.current = true;
    setError("");
    setSelectedProduct(product.id);
    try {
      await purchasePlan(session.user.id, product.id, session.signal);
      if (session.signal.aborted) return;
      alert(`Successfully purchased ${product.name}!`);
      window.location.replace("/dashboard");
    } catch {
      if (session.signal.aborted) return;
      busy.current = false;
      setError(`Purchase not confirmed. Select ${product.name} again to retry.`);
    }
  };

  if (!session) {
    return (
      <div style={{ maxWidth: "800px", margin: "100px auto", padding: "20px" }}>
        <p>Loading...</p>
      </div>
    );
  }

  const purchasing = selectedProduct !== null && !error;

  return (
    <div style={{ maxWidth: "800px", margin: "100px auto", padding: "20px" }}>
      <div style={{ marginBottom: "40px" }}>
        <h1>Choose Your Plan</h1>
        <p>Select a plan to get started with ACME</p>
        {error && <p role="alert">{error}</p>}
      </div>

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(250px, 1fr))",
          gap: "20px",
        }}
      >
        {PRODUCTS.map((product) => (
          <div
            key={product.id}
            data-testid={`product-${product.id}`}
            style={{
              padding: "30px",
              background: "#f5f5f5",
              borderRadius: "8px",
              border: "2px solid #ddd",
              textAlign: "center",
            }}
          >
            <h2 style={{ marginBottom: "10px" }}>{product.name}</h2>
            <p
              style={{ fontSize: "32px", fontWeight: "bold", margin: "20px 0" }}
            >
              ${product.price}
              <span style={{ fontSize: "16px", fontWeight: "normal" }}>
                /mo
              </span>
            </p>
            <button
              onClick={() => void handlePurchase(product)}
              disabled={purchasing || (selectedProduct !== null && selectedProduct !== product.id)}
              data-testid={`purchase-${product.id}`}
              style={{
                width: "100%",
                padding: "12px",
                background: purchasing ? "#ccc" : "#0070f3",
                color: "white",
                border: "none",
                borderRadius: "4px",
                fontSize: "16px",
                cursor: purchasing ? "not-allowed" : "pointer",
                marginTop: "20px",
              }}
            >
              {selectedProduct === product.id
                ? purchasing ? "Processing..." : "Retry purchase"
                : "Purchase"}
            </button>
          </div>
        ))}
      </div>

      <div style={{ marginTop: "40px", textAlign: "center" }}>
        <a
          href="/dashboard"
          style={{ color: "#0070f3", textDecoration: "none" }}
          data-testid="back-to-dashboard"
        >
          ← Back to Dashboard
        </a>
      </div>
    </div>
  );
}
