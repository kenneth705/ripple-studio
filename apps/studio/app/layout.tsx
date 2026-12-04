import type { Metadata } from "next";
import "./globals.css";
import "./inputs.css";
import "./brand.css";

export const metadata: Metadata = {
  title: "Creative Studio",
  description: "Creative Studio — powered by fal, rendered with Hyperframes.",
};

// Dark by default; respects a saved choice before first paint (no flash).
const themeScript = `try{var t=localStorage.getItem("ripple-theme");document.documentElement.dataset.theme=t==="light"?"light":"dark"}catch(e){document.documentElement.dataset.theme="dark"}`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" data-theme="dark" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
      </head>
      <body>{children}</body>
    </html>
  );
}
