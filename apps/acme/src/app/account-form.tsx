"use client";

import { useEffect, useRef, useState, type SubmitEvent } from "react";
import { captureSignup } from "@/lib/refref-browser";

function Field({ id, label, name, type }: {
  id: string;
  label: string;
  name: string;
  type: "text" | "email" | "password";
}) {
  return (
    <div style={{ marginBottom: "15px" }}>
      <label htmlFor={name} style={{ display: "block", marginBottom: "5px" }}>{label}</label>
      <input
        id={name} name={name} type={type} required data-testid={`${id}-${name}`}
        style={{ width: "100%", padding: "8px", fontSize: "14px", border: "1px solid #ccc", borderRadius: "4px" }}
      />
    </div>
  );
}

export function AccountForm({ mode }: { mode: "signup" | "login" }) {
  const signup = mode === "signup";
  const title = signup ? "Signup" : "Login";
  const id = `acme-${mode}`;
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const active = useRef<AbortController | null>(null);

  useEffect(() => {
    // Retire the submission, not the visitor's independent referral grant.
    const retire = () => {
      active.current?.abort();
      active.current = null;
    };
    const hide = () => {
      retire();
      setLoading(false);
    };
    window.addEventListener("pagehide", hide);
    return () => {
      window.removeEventListener("pagehide", hide);
      retire();
    };
  }, []);

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setError("");
    setLoading(true);
    const form = new FormData(event.currentTarget);
    const credentials = { email: form.get("email"), password: form.get("password") };
    const referralConsent = form.has("referralConsent");
    let timer: number | undefined;
    try {
      // Login never captures or changes a referral. Signup may proceed without a handle.
      const skipHandle = signup && !await captureSignup(referralConsent);
      if (controller.signal.aborted) return;
      timer = window.setTimeout(() => controller.abort(), signup ? 35_000 : 10_000);
      const response = await fetch(`/api/${mode}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(skipHandle && { "X-Acme-Skip-Handle": "1" }),
        },
        body: JSON.stringify(signup ? { ...credentials, name: form.get("name"), referralConsent } : credentials),
        redirect: "error",
        ...(signup && { referrerPolicy: "no-referrer" }),
        signal: controller.signal,
      });
      const result: unknown = await response.json();
      controller.signal.throwIfAborted();
      if (response.ok && result && typeof result === "object" && "success" in result && result.success === true) {
        window.location.replace("/dashboard");
        return;
      }
      setError(result && typeof result === "object" && "error" in result && typeof result.error === "string" && result.error
        ? result.error : `${title} failed`);
    } catch {
      if (active.current !== controller) return;
      setError("Network error. Please try again.");
    } finally {
      window.clearTimeout(timer);
    }
    active.current = null;
    setLoading(false);
  }

  return (
    <div style={{ maxWidth: "400px", margin: "100px auto", padding: "20px" }}>
      <h1>ACME {title}</h1>
      <p>{signup
        ? "Use a made-up name, test email and throwaway password. This demo keeps them in memory."
        : "Use your test account and a throwaway password."}</p>
      {error && (
        <div data-testid={`${id}-error`} role="alert"
          style={{ marginTop: "20px", padding: "10px", background: "#fee", color: "#c00", borderRadius: "4px" }}>
          {error}
        </div>
      )}
      <form method="post" action={`/api/${mode}`} onSubmit={event => void submit(event)} style={{ marginTop: "30px" }}>
        {signup && <Field id={id} name="name" type="text" label="Full Name" />}
        <Field id={id} name="email" type="email" label="Email" />
        <Field id={id} name="password" type="password" label="Password" />
        {signup && (
          <label style={{ display: "block", marginBottom: "15px" }}>
            <input type="checkbox" name="referralConsent" disabled={loading} onChange={(event) => {
              if (!event.currentTarget.checked) void captureSignup(false);
            }} />{" "}
            Use my referral link (optional). Allow a first-party cookie to link
            this signup to the person who referred me.
          </label>
        )}
        <button type="submit" disabled={loading} data-testid={`${id}-submit`} style={{
          width: "100%", padding: "10px", background: loading ? "#ccc" : "#0070f3", color: "white",
          border: "none", borderRadius: "4px", fontSize: "16px", cursor: loading ? "not-allowed" : "pointer",
        }}>
          {signup ? (loading ? "Creating account..." : "Sign Up") : (loading ? "Logging in..." : "Login")}
        </button>
      </form>
      <div style={{ marginTop: "20px", textAlign: "center" }}>
        <a href={signup ? "/login" : "/signup"} style={{ color: "#0070f3" }}>
          {signup ? "Already have an account? Log in" : "Sign up or finish registration"}
        </a>
      </div>
    </div>
  );
}
