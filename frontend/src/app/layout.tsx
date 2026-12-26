import type { Metadata } from "next";
import { GeistSans } from "geist/font/sans";
import { GeistMono } from "geist/font/mono";
import "./globals.css";
import { WalletProvider } from "../components/wallet-provider";
import { Nav } from "../components/layout/nav";
import { isTestnetPassphrase } from "../lib/config";
import { siteUrl } from "../lib/share-card";

const DESCRIPTION = `Optimistic verification layer for Soroban escrow, backed by real Stellar${
  isTestnetPassphrase() ? " testnet" : ""
} re-execution consensus.`;

export const metadata: Metadata = {
  metadataBase: siteUrl(),
  title: { default: "Verity", template: "%s · Verity" },
  description: DESCRIPTION,
  openGraph: { type: "website", siteName: "Verity", title: "Verity", description: DESCRIPTION },
  twitter: { card: "summary_large_image", title: "Verity", description: DESCRIPTION },
};

const THEME_INIT_SCRIPT = `
(function () {
  try {
    var stored = localStorage.getItem("verity-theme");
    var theme = stored || (window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark");
    document.documentElement.setAttribute("data-theme", theme);
  } catch (e) {}
})();
`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${GeistSans.variable} ${GeistMono.variable}`} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
      </head>
      <body className="min-h-[100dvh] font-sans antialiased">
        <a
          href="#content"
          className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-30 focus:rounded-md focus:bg-surface-raised focus:px-4 focus:py-2 focus:text-sm focus:outline-2 focus:outline-accent"
        >
          Skip to content
        </a>
        <WalletProvider>
          <Nav />
          <main id="content" className="mx-auto max-w-7xl px-4 pb-16 pt-8 sm:px-6 lg:px-8">
            {children}
          </main>
        </WalletProvider>
      </body>
    </html>
  );
}
