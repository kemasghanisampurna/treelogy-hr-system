/**
 * Sign-in form. Posts to the Rust API, which sets HttpOnly session cookies;
 * the browser never sees a token.
 */
import { Eye, EyeOff, Loader2, LogIn } from "lucide-react";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/field";
import { SuccessCheck } from "@/components/ui/success-check";

/** Only same-site paths may be used as the after-login destination. */
function nextPath(): string {
  const raw = new URLSearchParams(window.location.search).get("next");
  return raw && raw.startsWith("/") && !raw.startsWith("//") ? raw : "/dashboard";
}

export default function LoginForm() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [success, setSuccess] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function onSuccess() {
    // Flag a fresh login so the dashboard can prompt to enable notifications.
    try {
      sessionStorage.setItem("treelogy-just-logged-in", "1");
    } catch {
      /* ignore */
    }
    setSuccess(true);
    // Let the checkmark draw, then glide in. `replace` so Back never returns here.
    window.setTimeout(() => window.location.replace(nextPath()), 1100);
  }

  async function submit(event: React.SyntheticEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const response = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json", "x-requested-with": "hris" },
        body: JSON.stringify({ email, password }),
      });
      if (response.ok) return onSuccess();
      setError(response.status === 401 || response.status === 400 || response.status === 422
        ? "Email atau kata sandi salah."
        : "Layanan sedang tidak bisa dihubungi. Coba lagi sebentar lagi.");
    } catch {
      setError("Terjadi kesalahan. Coba lagi.");
    }
    setBusy(false);
  }

  return (
    <>
      <form onSubmit={submit} className="card space-y-4 p-6">
        <Field label="Email" htmlFor="email">
          <Input
            id="email"
            type="email"
            autoComplete="email"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="nama@treelogy.com"
          />
        </Field>

        <Field label="Kata sandi" htmlFor="password">
          <div className="relative">
            <Input
              id="password"
              type={show ? "text" : "password"}
              autoComplete="current-password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="••••••••"
              className="pr-10"
            />
            <button
              type="button"
              onClick={() => setShow((s) => !s)}
              className="absolute right-2 top-1/2 flex h-7 w-7 -translate-y-1/2 cursor-pointer items-center justify-center rounded-lg text-faint hover:text-ink"
              aria-label={show ? "Sembunyikan" : "Tampilkan"}
            >
              {show ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
            </button>
          </div>
        </Field>

        {error && <p className="rounded-xl bg-clay-soft px-3 py-2 text-sm text-[#8c3c1f]">{error}</p>}

        <div className="text-right">
          <a href="/forgot-password" className="text-xs font-medium text-forest-700 hover:underline">
            Lupa kata sandi?
          </a>
        </div>

        <Button type="submit" size="lg" className="w-full" disabled={busy}>
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <LogIn className="h-4 w-4" />}
          Masuk
        </Button>
      </form>

      {success && (
        <div className="grain fixed inset-0 z-[90] flex flex-col items-center justify-center bg-cream animate-overlay">
          <div className="animate-pop-in animate-glow flex h-24 w-24 items-center justify-center rounded-full bg-forest-600 text-cream">
            <SuccessCheck className="h-12 w-12 text-cream" />
          </div>
          <p className="fade-up mt-6 font-display text-lg font-semibold text-ink" style={{ animationDelay: "0.5s" }}>
            Berhasil masuk
          </p>
          <p className="fade-up mt-1 text-sm text-muted" style={{ animationDelay: "0.62s" }}>
            Mengalihkan ke dashboard…
          </p>
        </div>
      )}
    </>
  );
}
