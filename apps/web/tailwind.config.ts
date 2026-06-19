import type { Config } from "tailwindcss";

// A restrained "fintech terminal" palette: deep slate canvas, a single emerald
// accent for value/success, amber for pending/in-flight, rose for failure.
const config: Config = {
  content: ["./app/**/*.{ts,tsx}", "./components/**/*.{ts,tsx}", "./lib/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        canvas: "#0a0e14",
        panel: "#11161f",
        "panel-2": "#161c27",
        edge: "#222a37",
        ink: "#e6edf3",
        muted: "#8b97a7",
        faint: "#5b6675",
        accent: "#34d399", // emerald — value, settled
        warn: "#fbbf24", // amber — pending / in-flight
        danger: "#fb7185", // rose — failed / blocked
        info: "#60a5fa", // blue — informational
      },
      fontFamily: {
        mono: ["var(--font-mono)", "ui-monospace", "SFMono-Regular", "Menlo", "monospace"],
        sans: ["var(--font-sans)", "ui-sans-serif", "system-ui", "sans-serif"],
      },
      boxShadow: {
        panel: "0 1px 0 0 rgba(255,255,255,0.02) inset, 0 8px 24px -12px rgba(0,0,0,0.6)",
        glow: "0 0 0 1px rgba(52,211,153,0.25), 0 0 24px -6px rgba(52,211,153,0.35)",
      },
      keyframes: {
        pulseDot: {
          "0%,100%": { opacity: "1" },
          "50%": { opacity: "0.35" },
        },
        slideIn: {
          from: { opacity: "0", transform: "translateY(-4px)" },
          to: { opacity: "1", transform: "translateY(0)" },
        },
      },
      animation: {
        pulseDot: "pulseDot 1.6s ease-in-out infinite",
        slideIn: "slideIn 0.25s ease-out",
      },
    },
  },
  plugins: [],
};

export default config;
