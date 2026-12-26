import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { chromium } from "playwright";

const require = createRequire(import.meta.url);
const fixture = Array.from({ length: 50 }, (_, i) => ({
  id: i + 1,
  gender: i < 36 ? "Men" : i < 49 ? "Women" : "Unisex",
  masterCategory: "Apparel",
  subCategory: "Topwear",
  articleType: "Shirts",
  baseColour: "Blue",
  season: "Summer",
  year: 2025,
  usage: "Casual",
  productDisplayName: `Sample product ${i + 1}`,
  imageURL: "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
  priceUSD: 10,
}));

// Mount the real shop page with React in a browser, without loading the
// unrelated Next.js layout, login, remote fonts or agent service.
async function startShop(t) {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const dir = await mkdtemp(join(tmpdir(), "sample-shop-pagination-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const entry = join(dir, "entry.tsx");
  const navigation = join(dir, "navigation.ts");
  const loader = join(dir, "typescript-loader.cjs");
  await writeFile(entry, `
    import React from "react";
    import { createRoot } from "react-dom/client";
    import ShopHomePage from "@/app/shop/page";
    createRoot(document.getElementById("root")).render(<ShopHomePage />);
  `);
  await writeFile(navigation, 'export const usePathname = () => "/shop";');
  await writeFile(loader, `
    const ts = require(${JSON.stringify(require.resolve("typescript"))});
    module.exports = function (source) {
      return ts.transpileModule(source, { compilerOptions: {
        target: ts.ScriptTarget.ES2018,
        module: ts.ModuleKind.ESNext,
        jsx: ts.JsxEmit.ReactJSX,
      } }).outputText;
    };
  `);

  // Reuse the webpack and TypeScript already installed by the sample app.
  const webpackModule = require("next/dist/compiled/webpack/webpack");
  webpackModule.init();
  await new Promise((resolve, reject) => {
    webpackModule.webpack({
      mode: "development",
      devtool: false,
      context: root,
      entry,
      output: { path: dir, filename: "bundle.js" },
      resolve: {
        extensions: [".tsx", ".ts", ".jsx", ".js", ".json"],
        modules: [join(root, "node_modules"), join(root, "..", "node_modules"), "node_modules"],
        alias: {
          "@": root,
          "next/navigation$": navigation,
          react: dirname(require.resolve("react/package.json")),
          "react-dom": dirname(require.resolve("react-dom/package.json")),
        },
      },
      module: { rules: [{ test: /\.tsx?$/, exclude: /node_modules/, use: loader }] },
    }, (error, stats) => {
      if (error) reject(error);
      else if (stats.hasErrors()) reject(new Error(stats.toString({ all: false, errors: true })));
      else resolve();
    });
  });

  return readFile(join(dir, "bundle.js"), "utf8");
}

test("sample shop filtering keeps a valid visible page", { timeout: 60_000 }, async (t) => {
  const bundle = await startShop(t);
  const browser = await chromium.launch();

  t.after(() => browser.close());

  async function openShop(subtest) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    subtest.after(() => page.close());
    page.setDefaultTimeout(5_000);
    page.on("pageerror", (error) => console.error("Page error:", error.message));
    await page.setContent('<html><body><div id="root"></div></body></html>');
    await page.evaluate((catalog) => {
      window.fetch = async (url) => {
        if (url !== "/api/store/styles") throw new Error("Unexpected request");
        return new Response(JSON.stringify(catalog), {
          headers: { "Content-Type": "application/json" },
        });
      };
    }, fixture);
    await page.addScriptTag({ content: bundle });
    await page.getByRole("heading", { name: "Sample product 1", exact: true }).waitFor();
    return page;
  }

  const cards = (page) => page.locator("section h3");
  const activePage = (page) => page.locator('[data-slot="pagination-link"][aria-current="page"]');
  const pageNumber = (page, number) =>
    page.locator('[data-slot="pagination-link"]').filter({ hasText: new RegExp(`^${number}$`) });
  const filter = (page, label) => page.locator("aside").getByText(label, { exact: true });

  async function assertPage(page, number, firstProduct, count) {
    await page.getByRole("heading", { name: firstProduct, exact: true }).waitFor({ timeout: 4_000 });
    assert.equal(await activePage(page).textContent(), String(number));
    assert.equal(await cards(page).count(), count);
  }

  await t.test("a one-product filter from page 3 moves to page 1 and stays there on clearing", async (subtest) => {
    const page = await openShop(subtest);
    await pageNumber(page, 3).click();
    await assertPage(page, 3, "Sample product 25", 12);
    await filter(page, "Unisex").click();
    await assertPage(page, 1, "Sample product 50", 1);
    await filter(page, "Unisex").click();
    await assertPage(page, 1, "Sample product 1", 12);
  });

  await t.test("a two-page filter clamps to page 2, with previous/next still usable", async (subtest) => {
    const page = await openShop(subtest);
    await pageNumber(page, 3).click();
    await filter(page, "Women").click();
    await assertPage(page, 2, "Sample product 49", 1);
    await page.locator('[aria-label="Go to previous page"]').click();
    await assertPage(page, 1, "Sample product 37", 12);
    await page.locator('[aria-label="Go to next page"]').click();
    await assertPage(page, 2, "Sample product 49", 1);
  });

  await t.test("a genuine empty filter still shows no results and clears the stale page", async (subtest) => {
    const page = await openShop(subtest);
    await pageNumber(page, 3).click();
    await filter(page, "Boys").click();
    await page.getByText("We looked everywhere...", { exact: false }).waitFor();
    assert.equal(await cards(page).count(), 0);
    await filter(page, "Boys").click();
    await assertPage(page, 1, "Sample product 1", 12);
  });

  await t.test("normal first and last pages and an in-range filter are unchanged", async (subtest) => {
    const page = await openShop(subtest);
    await assertPage(page, 1, "Sample product 1", 12);
    await pageNumber(page, 5).click();
    await assertPage(page, 5, "Sample product 49", 2);
    await page.locator('[aria-label="Go to next page"]').click();
    await assertPage(page, 5, "Sample product 49", 2);
    await pageNumber(page, 2).click();
    await filter(page, "Men").click();
    await assertPage(page, 2, "Sample product 13", 12);
  });
});
