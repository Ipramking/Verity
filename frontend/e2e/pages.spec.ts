import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

const id = (n: string) => `00000000-0000-4000-8000-00000000000${n}`;

const ROUTES: Array<{ name: string; path: string; status?: number }> = [
  { name: "home", path: "/" },
  { name: "submissions", path: "/submissions" },
  { name: "submission-pending", path: `/submissions/${id("1")}` },
  { name: "submission-verified-by-default", path: `/submissions/${id("2")}` },
  { name: "submission-slashed", path: `/submissions/${id("3")}` },
  { name: "submission-challenged", path: `/submissions/${id("4")}` },
  { name: "submission-new", path: "/submissions/new" },
  { name: "reexecutors", path: "/reexecutors" },
  { name: "reexecutor-detail", path: `/reexecutors/${id("a")}` },
  { name: "reexecutor-register", path: "/reexecutors/register" },
  { name: "challenges", path: "/challenges" },
  { name: "reports", path: "/reports" },
  { name: "taxonomy", path: "/taxonomy" },
  { name: "not-found", path: "/no-such-page", status: 404 },
];

const VIEWPORTS = [
  { name: "phone", width: 375, height: 812 },
  { name: "desktop", width: 1280, height: 800 },
];

for (const viewport of VIEWPORTS) {
  for (const theme of ["light", "dark"] as const) {
    test.describe(`${viewport.name} ${theme}`, () => {
      test.use({ viewport: { width: viewport.width, height: viewport.height }, colorScheme: theme });

      for (const route of ROUTES) {
        test(route.name, async ({ page }, testInfo) => {
          const errors: string[] = [];
          page.on("pageerror", (err) => errors.push(err.message));
          page.on("console", (msg) => {
            // Chromium logs the expected 404 of the not-found page itself.
            if (msg.type() === "error" && route.status !== 404) errors.push(msg.text());
          });

          const response = await page.goto(route.path, { waitUntil: "networkidle" });
          expect(response?.status()).toBe(route.status ?? 200);
          // The error boundary answers 200, so check it did not take over.
          await expect(page.getByText(/something went wrong/i)).toHaveCount(0);

          const { scrollWidth, innerWidth } = await page.evaluate(() => ({
            scrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
          }));
          expect(scrollWidth).toBeLessThanOrEqual(innerWidth);

          const axe = await new AxeBuilder({ page }).analyze();
          const serious = axe.violations
            .filter((v) => v.impact === "serious" || v.impact === "critical")
            .map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`);
          expect(serious).toEqual([]);
          expect(errors).toEqual([]);

          await testInfo.attach("screenshot", {
            body: await page.screenshot({ fullPage: true }),
            contentType: "image/png",
          });
        });
      }
    });
  }
}
