import type { Config } from "tailwindcss";

// A premium consumer-banking palette: soft light canvas, white cards, a confident
// indigo primary, emerald for money-in, rose for money-out.
const config: Config = {
  content: ["./app/**/*.{ts,tsx}", "./components/**/*.{ts,tsx}", "./lib/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        canvas: "#f5f6fb",
        card: "#ffffff",
        line: "#e8eaf2",
        ink: "#1a1d29",
        sub: "#5b6072",
        faint: "#9aa0b4",
        brand: "#5b5bf0", // indigo
        "brand-dark": "#4242d6",
        "brand-soft": "#eef0fe",
        pos: "#10b981", // emerald — credit / money in
        neg: "#f43f5e", // rose — debit / money out
        warn: "#f59e0b",
        gold: "#b8860b",
      },
      fontFamily: {
        sans: ["var(--font-sans)", "ui-sans-serif", "system-ui", "-apple-system", "Segoe UI", "Roboto", "sans-serif"],
        mono: ["ui-monospace", "SFMono-Regular", "Menlo", "monospace"],
      },
      borderRadius: { xl: "0.9rem", "2xl": "1.2rem", "3xl": "1.6rem" },
      boxShadow: {
        card: "0 1px 2px rgba(26,29,41,0.04), 0 8px 24px -16px rgba(26,29,41,0.18)",
        soft: "0 1px 3px rgba(26,29,41,0.06)",
        brand: "0 8px 24px -8px rgba(91,91,240,0.45)",
      },
      keyframes: {
        rise: { from: { opacity: "0", transform: "translateY(6px)" }, to: { opacity: "1", transform: "translateY(0)" } },
        pop: { "0%": { transform: "scale(0.96)", opacity: "0" }, "100%": { transform: "scale(1)", opacity: "1" } },
      },
      animation: { rise: "rise 0.3s ease-out", pop: "pop 0.2s ease-out" },
    },
  },
  plugins: [],
};

export default config;
