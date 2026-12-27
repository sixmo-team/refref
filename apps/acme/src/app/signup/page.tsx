"use client";

import { useState } from "react";
import { captureSignup } from "@/lib/refref-browser";

export default function SignupPage() {
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (loading) return;
    setError("");
    setLoading(true);

    const formData = new FormData(e.currentTarget);
    const data = {
      name: formData.get("name") as string,
      email: formData.get("email") as string,
      password: formData.get("password") as string,
      referralConsent: formData.has("referralConsent"),
    };

    try {
      // The backend identifies the browser's handle with the signup.
      const identify = await captureSignup(data.referralConsent);
      const response = await fetch("/api/signup", {
        method: "POST",
        redirect: "error",
        referrerPolicy: "no-referrer",
        signal: AbortSignal.timeout(35_000),
        headers: {
          "Content-Type": "application/json",
          ...(!identify && { "X-Acme-Skip-Handle": "1" }),
        },
        body: JSON.stringify(data),
      });

      const result = (await response.json()) as { error?: string };

      if (!response.ok) {
        setError(result.error || "Signup failed");
        setLoading(false);
        return;
      }

      window.location.replace("/dashboard");
    } catch {
      setError("Network error. Please try again.");
      setLoading(false);
    }
  };

  return (
    <div style={{ maxWidth: "400px", margin: "100px auto", padding: "20px" }}>
      <h1>ACME Signup</h1>
      <p>Use a made-up name, test email and throwaway password. This demo keeps them in memory.</p>

      {error && (
        <div
          data-testid="acme-signup-error"
          role="alert"
          style={{
            marginTop: "20px",
            padding: "10px",
            background: "#fee",
            color: "#c00",
            borderRadius: "4px",
          }}
        >
          {error}
        </div>
      )}

      <form
        method="post"
        action="/api/signup"
        onSubmit={(e) => void handleSubmit(e)}
        style={{ marginTop: "30px" }}
      >
        <div style={{ marginBottom: "15px" }}>
          <label
            htmlFor="name"
            style={{ display: "block", marginBottom: "5px" }}
          >
            Full Name
          </label>
          <input
            id="name"
            name="name"
            type="text"
            required
            data-testid="acme-signup-name"
            style={{
              width: "100%",
              padding: "8px",
              fontSize: "14px",
              border: "1px solid #ccc",
              borderRadius: "4px",
            }}
          />
        </div>

        <div style={{ marginBottom: "15px" }}>
          <label
            htmlFor="email"
            style={{ display: "block", marginBottom: "5px" }}
          >
            Email
          </label>
          <input
            id="email"
            name="email"
            type="email"
            required
            data-testid="acme-signup-email"
            style={{
              width: "100%",
              padding: "8px",
              fontSize: "14px",
              border: "1px solid #ccc",
              borderRadius: "4px",
            }}
          />
        </div>

        <div style={{ marginBottom: "15px" }}>
          <label
            htmlFor="password"
            style={{ display: "block", marginBottom: "5px" }}
          >
            Password
          </label>
          <input
            id="password"
            name="password"
            type="password"
            required
            data-testid="acme-signup-password"
            style={{
              width: "100%",
              padding: "8px",
              fontSize: "14px",
              border: "1px solid #ccc",
              borderRadius: "4px",
            }}
          />
        </div>

        <label style={{ display: "block", marginBottom: "15px" }}>
          <input
            type="checkbox"
            name="referralConsent"
            disabled={loading}
            onChange={(event) => {
              if (!event.currentTarget.checked) void captureSignup(false);
            }}
          />{" "}
          Use my referral link (optional). Allow a first-party cookie to link
          this signup to the person who referred me.
        </label>

        <button
          type="submit"
          disabled={loading}
          data-testid="acme-signup-submit"
          style={{
            width: "100%",
            padding: "10px",
            background: loading ? "#ccc" : "#0070f3",
            color: "white",
            border: "none",
            borderRadius: "4px",
            fontSize: "16px",
            cursor: loading ? "not-allowed" : "pointer",
          }}
        >
          {loading ? "Creating account..." : "Sign Up"}
        </button>
      </form>

      <div style={{ marginTop: "20px", textAlign: "center" }}>
        <a href="/login" style={{ color: "#0070f3" }}>
          Already have an account? Log in
        </a>
      </div>
    </div>
  );
}
